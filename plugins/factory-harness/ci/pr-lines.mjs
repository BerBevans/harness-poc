// Counts the work in progress as the PR size check will count the PR, so the implementer knows
// when it nears the limit before anything is pushed. It compares the worktree, committed or not,
// with the commit where the branch left the base, as GitHub's PR diff does, and counts with the
// size check's own code. Untracked files count unless git ignores them. The index is never
// touched, so nothing gets staged, and the answer is advice: the size check on the PR decides.
//
// Differences from the check, all small: the spec copy is left out by its path, where the check
// also needs it to match the issue; a file name git has to quote isn't recognised as generated or
// as the spec copy, so it counts. After main is merged into the branch, the count starts from the
// run's base, not the new main, and an uncommitted rename counts as a delete and an add; both err high.
//
// The repo comes from FACTORY_REPO, never the folder the agent runs this from, and git is pinned to
// it: run from a subfolder, git would see only part of the untracked files, and from inside a
// nested repo it would read that repo's config, whose clean filter would run on the host.
//
// Usage: node pr-lines.mjs
// Environment: FACTORY_REPO and FACTORY_BASE_SHA (required), FACTORY_ISSUE (optional, to leave out
// its spec copy).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { COMMIT_SHA, plumbingEnvironment } from './dotnet.mjs';
import { runIfMain } from './lib/pull-request.mjs';
import { ACCEPTABLE, LIMIT, TARGET, countFiles, specCopyPath } from './pr-size.mjs';
import { gitEnvironment } from './run-agent.mjs';

const LARGEST_FILES_SHOWN = 5;
// git reads a file as binary if its first 8,000 bytes hold a NUL; GitHub gives such a file no patch.
const BINARY_PROBE = 8000;

/**
 * Runs git pinned to the repo, without system or global config and with the risky settings overridden.
 * Grafts and the commit graph are ignored too: a planted .git/info/grafts can hide commits from a
 * range. Throws on failure.
 */
export function git(repo, args, extraEnv = {}) {
  const result = spawnSync('git', ['-c', 'core.commitGraph=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...extraEnv, ...plumbingEnvironment(), ...gitEnvironment(), GIT_DIR: path.join(repo, '.git'), GIT_WORK_TREE: repo, GIT_GRAFT_FILE: '/dev/null/no-grafts' },
  });
  if (result.status !== 0 || result.error) {
    throw new Error(`git ${args[0]} failed: ${(result.stderr ?? '').trim() || result.error?.message || `exit code ${result.status}`}`);
  }
  return result.stdout;
}

// The file a `diff --git` section is about: the new name, or the old one for a deletion.
function sectionName(header) {
  const named = prefix => header.find(line => line.startsWith(prefix))?.slice(prefix.length);
  const plusName = named('+++ b/');
  return plusName ?? named('rename to ') ?? named('--- a/') ?? header[0].replace(/^diff --git a\/.* b\//, '');
}

/**
 * Splits `git diff` output into { filename, patch } per file, the patch starting at its first hunk
 * as GitHub's is. A binary file or a mode change has no hunk, so its patch is empty.
 */
export function splitDiff(text) {
  const sections = text.split(/^(?=diff --git )/m).filter(section => section.startsWith('diff --git '));
  return sections.map(section => {
    const lines = section.replace(/\n$/, '').split('\n');
    const firstHunk = lines.findIndex(line => line.startsWith('@@'));
    const header = firstHunk === -1 ? lines : lines.slice(0, firstHunk);
    return { filename: sectionName(header), patch: firstHunk === -1 ? '' : lines.slice(firstHunk).join('\n') };
  });
}

/** An untracked file as GitHub would show it once added: one hunk of added lines, or none if binary. */
export function untrackedFile(repo, filename) {
  const full = path.join(repo, filename);
  const stat = fs.lstatSync(full);
  if (stat.isSymbolicLink()) return { filename, patch: `@@ -0,0 +1 @@\n+${fs.readlinkSync(full)}` };
  if (!stat.isFile()) return { filename, patch: '' };
  const content = fs.readFileSync(full);
  if (content.subarray(0, BINARY_PROBE).includes(0)) return { filename, patch: '' };
  const lines = content.toString('utf8').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return { filename, patch: lines.length === 0 ? '' : [`@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => `+${line}`)].join('\n') };
}

/** Every changed file in the worktree against where HEAD left `baseSha`, tracked or untracked. */
export function changedFiles(repo, baseSha) {
  if (!COMMIT_SHA.test(baseSha ?? '')) throw new Error(`FACTORY_BASE_SHA must be a full commit SHA, not "${baseSha}".`);
  let start;
  try {
    start = git(repo, ['merge-base', baseSha, 'HEAD']).trim();
  } catch (error) {
    throw new Error(`Couldn't find where HEAD left the base ${baseSha} (a shallow clone, or no common commit): ${error.message}`);
  }
  const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/', start, '--'];
  const tracked = splitDiff(git(repo, diff));
  const untracked = git(repo, ['ls-files', '-z', '--others', '--exclude-standard'])
    .split('\0').filter(name => name !== '' && !name.endsWith('/'))
    .map(name => untrackedFile(repo, name));
  return [...tracked, ...untracked];
}

/** The count and what to tell the agent. */
export function report(files, issue) {
  if (issue && !/^\d+$/.test(issue)) throw new Error(`FACTORY_ISSUE must be an issue number, not "${issue}".`);
  const copy = issue ? specCopyPath(issue) : null;
  const specCopies = copy ? files.map(file => file.filename).filter(name => copy.test(name)) : [];
  const { sizes, total, generatedCount } = countFiles(files, specCopies);
  const leftOut = [
    ...(generatedCount > 0 ? [`${generatedCount} generated file${generatedCount === 1 ? '' : 's'}`] : []),
    ...(specCopies.length > 0 ? ['the spec copy'] : []),
  ];
  return [
    `${total} changed line${total === 1 ? '' : 's'} against the base, committed or not, not counting whitespace` +
      `${leftOut.length > 0 ? `, leaving out ${leftOut.join(' and ')}` : ''}.`,
    `The PR size check's target is ${TARGET}, ${ACCEPTABLE} is acceptable and ${LIMIT} is the limit.`,
    ...(sizes.length > 0 ? ['Largest:', ...sizes.slice(0, LARGEST_FILES_SHOWN).map(size => `  ${size.lines}  ${size.filename}`)] : []),
  ];
}

await runIfMain(import.meta.url, env => {
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be the absolute path of the checkout.');
  return { passed: true, lines: report(changedFiles(env.FACTORY_REPO, env.FACTORY_BASE_SHA), env.FACTORY_ISSUE) };
});
