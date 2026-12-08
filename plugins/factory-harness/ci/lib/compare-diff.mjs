// What a PR changed, line by line, from GitHub's compare API, so the coverage check can judge the
// lines a PR added and leave the rest to the loss check. It reads two commits' trees through the
// API, so the checkout needs neither history nor credentials.

import { getJson } from './pull-request.mjs';

// GitHub lists at most 300 files in a comparison and leaves the rest out without saying so.
export const MAX_FILES = 300;

/**
 * The files changed from `base` to `head`, as GitHub's compare API lists them. Throws unless `base`
 * is an ancestor of `head`, or if the list may have been cut short.
 */
export async function fetchChangedFiles({ apiUrl, repository, token, base, head, fetchImpl }) {
  const comparison = await getJson(`${apiUrl}/repos/${repository}/compare/${base}...${head}`, token, fetchImpl);
  if (!['ahead', 'identical'].includes(comparison.status)) {
    throw new Error(`${base} isn't an ancestor of ${head} (GitHub says "${comparison.status}"), so the changed lines can't be trusted.`);
  }
  const files = comparison.files ?? [];
  if (files.length >= MAX_FILES) {
    throw new Error(`${base}...${head} changes ${files.length} files or more, and GitHub lists at most ${MAX_FILES}, so the changed lines can't be trusted.`);
  }
  return files;
}

/** The line numbers, on the new side, that a unified diff patch adds or changes. */
export function addedLines(patch) {
  const added = new Set();
  let line = 0;
  for (const text of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) line = Number(hunk[1]);
    else if (text.startsWith('+')) added.add(line++);
    else if (text.startsWith(' ')) line++;
  }
  return added;
}

/**
 * Each changed file's added lines, by path, and the paths whose patch GitHub left out (a large or
 * binary file). A removed file adds nothing, nor does a rename or mode change with no added lines,
 * for which GitHub gives no patch.
 */
export function changedLines(files) {
  const lines = new Map();
  const missing = new Set();
  for (const file of files) {
    if (file.status === 'removed' || (file.patch === undefined && file.additions === 0)) continue;
    if (typeof file.patch === 'string') lines.set(file.filename, addedLines(file.patch));
    else missing.add(file.filename);
  }
  return { lines, missing };
}

/** Every path a comparison touched, under its new name and, for a rename, its old one. */
export const touchedPaths = files => new Set(files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean)));
