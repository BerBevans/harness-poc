// CI backstop for the suppressions hook rule. Fails a PR that adds suppressions to C# code or
// weakening properties to project files, unless its author is exempt: the people named in
// EXEMPT_USER_IDS, and Dependabot.
//
// It compares across the whole PR: for each rule, the added lines it matches against the removed
// lines it matches, as whole lines with whitespace normalised. Moving a suppression to another file
// is therefore allowed (though not its restore, see below); widening or swapping one isn't.
// A removed `#pragma warning restore` or `#nullable restore`/`enable` with no equal one added to the
// same file fails too.

import {
  CODE_SUPPRESSIONS, kindOf, lineMatcher, normaliseLine, RESTORE, suppressionRulesFor, unmatched,
} from '../hooks/rules/suppressions.mjs';
import { normalisePath } from '../hooks/lib/paths.mjs';
import { annotation, exemptResult, getJson, incompleteListing, isExempt, runIfMain, runOnPullRequest } from './lib/pull-request.mjs';

const CHECK_NAME = 'suppression scan';

const FIX =
  'Suppressions are not allowed; fix the underlying warning or test instead. Code excluded from coverage ' +
  'needs tests instead. Build settings belong in the ' +
  "shared Directory.Build.props, which is human-owned, so remove them from project files. If you believe a " +
  "suppression or setting is needed, don't add it: comment on the issue to explain why.";

// A project-file match may switch a setting on, not off, so it isn't called a suppression.
const DESCRIPTIONS = {
  'build-setting': name => `Sets ${name}, a build setting only the shared Directory.Build.props may set.`,
  'solution-entry': name => `Adds a ${name}; only .csproj projects may be added.`,
  'coverage-exclusion': name => `Excludes code from coverage: ${name}.`,
  'suppression': name => `Adds a suppression: ${name}.`,
};
const describeRestore = () => 'Removes a #pragma warning restore or #nullable restore, which widens a suppression to the end of the file.';
const describe = name => DESCRIPTIONS[kindOf(name)](name);

/**
 * Splits a unified diff hunk list, as the API's `patch` field gives it, into added and removed text.
 * `lineStarts` maps each added line's offset in `addedText` to its line number in the new file;
 * `addedLines` pairs each added line with its line number.
 */
export function parsePatch(patch) {
  const added = [];
  const addedLines = [];
  const lineStarts = [];
  const removed = [];
  let newLine = 0;
  let offset = 0;

  for (const line of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
    } else if (line.startsWith('+')) {
      lineStarts.push({ offset, line: newLine });
      added.push(line.slice(1));
      addedLines.push({ text: line.slice(1), line: newLine });
      offset += line.length; // the text without '+', plus the joining newline
      newLine++;
    } else if (line.startsWith('-')) {
      removed.push(line.slice(1));
    } else if (!line.startsWith('\\')) {
      newLine++; // a context line
    }
  }
  return { addedText: added.join('\n'), removedText: removed.join('\n'), lineStarts, addedLines, removedLines: removed };
}

const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

const rulesFor = path => suppressionRulesFor(normalisePath(path ?? ''));

/**
 * The scanned files GitHub gave no diff for, leaving out removed and empty ones. It gives none for a
 * very large change, a rename or change of mode alone, or a file git reads as binary, with no line
 * counts for the last three. C# saved as UTF-16 or holding a NUL is binary to git, and still compiles.
 */
const withoutDiff = files => files.filter(file => rulesFor(file.filename).length > 0
  && typeof file.patch !== 'string' && file.status !== 'removed' && file.sha !== EMPTY_BLOB);

// A file renamed from a path with other rules (notes.txt to Notes.cs): a diff shows only the lines that
// changed, so the rest of it would never be scanned.
const renamedIntoScan = file => file.status === 'renamed' && rulesFor(file.filename).length > 0
  && rulesFor(file.previous_filename) !== rulesFor(file.filename);

/**
 * The new paths of the files renamed without a diff whose content is what the old path holds on the
 * base branch. A binary file that was renamed and edited looks the same in the file list, so only the
 * blob can tell them apart. Needs contents read.
 */
export async function unchangedRenames({ env, files, base, fetchImpl }) {
  const unchanged = new Set();
  for (const file of withoutDiff(files).filter(f => f.status === 'renamed')) {
    const oldPath = file.previous_filename.split('/').map(encodeURIComponent).join('/');
    const url = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/contents/${oldPath}?ref=${base.sha}`;
    let old;
    try {
      old = await getJson(url, env.GITHUB_TOKEN, fetchImpl);
    } catch (error) {
      throw new Error(`${error.message} Checking a renamed file needs contents: read in the workflow's permissions, and the original still on the base branch: if it isn't there, update the branch.`);
    }
    if (old.sha === file.sha) unchanged.add(file.filename);
  }
  return unchanged;
}

/** Decides the check from data already fetched. Returns { passed, lines }. */
export function evaluate({ author, files, changedFileCount, exemptUserIds, unchanged = new Set() }) {
  if (isExempt(author, exemptUserIds)) return exemptResult(author, CHECK_NAME);
  const incomplete = incompleteListing(files, changedFileCount);
  if (incomplete) return incomplete;

  const moved = files.filter(renamedIntoScan);
  if (moved.length > 0) {
    return {
      passed: false,
      lines: [
        ...moved.map(file => annotation(file.filename, `This was renamed from ${file.previous_filename}, which isn't scanned the same way, so its unchanged lines were never checked.`)),
        'Add it as a new file in one PR and remove the old one in another.',
      ],
    };
  }

  const unreadable = withoutDiff(files).filter(file => !unchanged.has(file.filename));
  if (unreadable.length > 0) {
    return {
      passed: false,
      lines: [
        ...unreadable.map(file => annotation(file.filename, "GitHub didn't return this file's diff, so it can't be scanned.")),
        'GitHub leaves out the diff for a very large change, a change of file mode alone, or a file git reads as binary. ' +
          'Split a large change into smaller PRs, undo a change of mode, and save source files as UTF-8 text. ' +
          'If the file was already binary on the target branch, the owner has to convert it.',
      ],
    };
  }

  // For each rule: the added lines it matches, with where they are, and the removed lines it matches.
  const tally = new Map();
  const restores = { added: [], removed: [] };
  for (const file of files) {
    const path = normalisePath(file.filename);
    const rules = suppressionRulesFor(path);
    if (rules.length === 0 || typeof file.patch !== 'string') continue;
    const { addedLines, removedLines } = parsePatch(file.patch);
    const added = addedLines.map(({ text, line }) => ({ text: normaliseLine(text), path: file.filename, line }));
    const removed = removedLines.map(normaliseLine);
    for (const rule of rules) {
      const counts = lineMatcher(rule, path);
      const entry = tally.get(rule.name) ?? { added: [], removed: [] };
      entry.added.push(...added.filter(a => counts(a.text)));
      entry.removed.push(...removed.filter(counts));
      tally.set(rule.name, entry);
    }
    if (rules === CODE_SUPPRESSIONS) {
      const counts = lineMatcher(RESTORE, path);
      restores.added.push(...added.filter(a => counts(a.text)).map(a => `${file.filename}\0${a.text}`));
      restores.removed.push(...removed.filter(counts).map(text => ({ text, path: file.filename })));
    }
  }

  // Each added line is paired off with an equal removed line; those left over are new.
  const text = item => item.text;
  const lines = [
    ...[...tally].flatMap(([name, entry]) => unmatched(entry.added, entry.removed, text)
      .map(({ path, line }) => annotation(path, describe(name), line))),
    ...unmatched(restores.removed, restores.added, r => `${r.path}\0${r.text}`).map(({ path }) => annotation(path, describeRestore())),
  ];
  if (lines.length === 0) return { passed: true, lines: ['No new suppressions.'] };
  return { passed: false, lines: [...lines, FIX] };
}

export const run = ({ env, fetchImpl, ...options }) => runOnPullRequest({
  checkName: CHECK_NAME,
  env,
  fetchImpl,
  ...options,
  evaluate: async input => evaluate({
    ...input,
    unchanged: isExempt(input.author, input.exemptUserIds)
      ? undefined
      : await unchangedRenames({ env, files: input.files, base: input.base, fetchImpl }),
  }),
});

await runIfMain(import.meta.url, env => run({ env }));
