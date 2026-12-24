// Decides what an implementer run posts, from local git and the agent's files only. It holds no
// token and writes nothing to GitHub: implement-post.mjs carries the plan out, and posts nothing the
// plan doesn't hold. Everything the agent wrote is untrusted, because code it ran in the container
// could write any worktree path, so files are read through lstat and symlinks are refused.
//
// The plan, as JSON:
//   head      the commit checked, the one to push
//   push      whether to push it to factory/issue-<issue>
//   pr        null, or { draft, body }: body null keeps the PR's description (implement-post uses a
//             fixed one when it has to create the PR)
//   comment   the issue comment: the agent's, or a fixed failure comment
//   outcome   the agent's outcome, or null when the run didn't end validly
// The failure comment never quotes what the agent wrote, since it isn't scanned for secrets. File
// names it chose go to the job log only, and only when they don't look like secrets.
//
// Usage: node implement-plan.mjs <plan file>
// Environment: FACTORY_REPO (absolute), FACTORY_BASE_SHA (the commit the agent started from: the
// merged head on a resumed run), FACTORY_ISSUE, FACTORY_RUN_KIND (implement or fix), AGENT_OUTCOME and TESTS_OUTCOME (the agent step's
// and the workflow test run's outcomes), SECRET_VALUES (as for spec-post.mjs), TRANSCRIPT_KEPT and
// TRANSCRIPT_KEY (as for spec-post.mjs).

import fs from 'node:fs';
import path from 'node:path';
import { COMMIT_SHA } from './dotnet.mjs';
import { normalisePath } from '../hooks/lib/paths.mjs';
import { guardrailPathsTouched } from './guardrail-paths.mjs';
import { runIfMain } from './lib/pull-request.mjs';
import { holdsMarker, RUN_KINDS } from './lib/run-marker.mjs';
import { git } from './pr-lines.mjs';
import { findSecrets, knownSecrets } from './spec-post.mjs';
import { withTranscriptNote } from './lib/transcript.mjs';
import { citationProblems, testMethodNames } from './lib/scenario-citations.mjs';

export const OUTCOMES = ['done', 'blocked', 'too-big'];
const RUN_FOLDER = '.factory/run';
const PROGRESS_NOTE = '.factory/progress.md';
// input.md is the workflow's; the agent writes the other three.
const RUN_FILES = ['input.md', 'outcome.json', 'pr.md', 'comment.md'];
const MAX_PR_BODY = 60000;
const MAX_COMMENT = 4000;
// Larger than either limit allows, so an oversized file is refused before it is read into memory.
const MAX_FILE_BYTES = 256 * 1024;
const SYMLINK_MODE = '120000';
const SUBMODULE_MODE = '160000';

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

/**
 * Reads a file the agent may have planted, refusing a symlink anywhere below the repo. The checks and
 * the open are separate steps, so this is safe only once nothing the agent started is still running.
 */
export function readUntrusted(repo, relative) {
  let current = repo;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    if (fs.lstatSync(current).isSymbolicLink()) throw new Error('symlink');
  }
  // O_NONBLOCK: a FIFO planted at the path would otherwise hang the open until the job times out.
  const fd = fs.openSync(current, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error('not a plain file');
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Reads and checks the agent's files. Returns { problem } or { outcome, prBody, comment }. */
export function readOutputs(repo) {
  const folder = path.join(repo, RUN_FOLDER);
  let present;
  try {
    if (fs.lstatSync(path.join(repo, '.factory')).isSymbolicLink() || !fs.lstatSync(folder).isDirectory()) {
      return { problem: `${RUN_FOLDER} isn't a folder` };
    }
    present = fs.readdirSync(folder);
  } catch {
    return { problem: `it didn't write ${RUN_FOLDER}` };
  }
  const extra = present.filter(name => !RUN_FILES.includes(name));
  if (extra.length > 0) return { problem: `it wrote ${plural(extra.length, 'file')} in ${RUN_FOLDER} it shouldn't have` };
  const missing = RUN_FILES.slice(1).filter(name => !present.includes(name));
  if (missing.length > 0) return { problem: `it didn't write ${missing.join(', ')}` };

  const files = {};
  for (const name of RUN_FILES.slice(1)) {
    try {
      files[name] = readUntrusted(repo, `${RUN_FOLDER}/${name}`);
    } catch {
      return { problem: `${name} isn't a plain file under ${MAX_FILE_BYTES / 1024} KiB` };
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(files['outcome.json']);
  } catch {
    return { problem: 'outcome.json isn\'t valid JSON' };
  }
  if (!OUTCOMES.includes(parsed?.outcome)) return { problem: `the outcome isn't one of ${OUTCOMES.join(', ')}` };
  const prBody = files['pr.md'].trim();
  const comment = files['comment.md'].trim();
  if (!prBody || prBody.length > MAX_PR_BODY) return { problem: `the PR description is empty or over ${MAX_PR_BODY} characters` };
  if (!comment || comment.length > MAX_COMMENT) return { problem: `the comment is empty or over ${MAX_COMMENT} characters` };
  // Only the post step writes a run marker: one in the agent's text could pass for it.
  if (holdsMarker(comment)) return { problem: 'the comment holds a factory marker, which only the workflow writes' };
  return { outcome: parsed.outcome, prBody, comment };
}

/**
 * Checks the commits the agent added. Returns { problem } when nothing may be pushed, or
 * { head, commits, progressNote }, head being the commit checked. The agent may only add commits on
 * top of the base: no rewritten history, no merges, and nothing that touches a guardrail path, adds a
 * symlink or submodule, or commits a factory file other than the progress note.
 */
export function checkCommits(repo, baseSha) {
  if (!COMMIT_SHA.test(baseSha ?? '')) throw new Error(`FACTORY_BASE_SHA must be a full commit SHA, not "${baseSha}".`);
  // Every check reads this one commit, so a later step pushes exactly what was checked.
  const head = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  try {
    git(repo, ['merge-base', '--is-ancestor', baseSha, head]);
  } catch {
    return { problem: 'its commits don\'t sit on top of the commit it started from' };
  }
  const commits = git(repo, ['rev-list', `${baseSha}..${head}`]).split('\n').filter(Boolean).length;
  const merges = git(repo, ['rev-list', '--merges', `${baseSha}..${head}`]).split('\n').filter(Boolean).length;
  if (merges > 0) return { problem: `it made ${plural(merges, 'merge commit')}` };

  // ":<old mode> <new mode> <old sha> <new sha> <status>\0<path>\0" per file, renames split. diff-tree is
  // plumbing, so it ignores the diff.ignoreSubmodules=all that GIT_SETTINGS sets, but a committed
  // .gitmodules with ignore = all still hides a gitlink from it; only the option overrides both.
  const fields = git(repo, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--ignore-submodules=none', baseSha, head]).split('\0');
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, newMode, , , status] = fields[i].slice(1).split(' ');
    changes.push({ filename: fields[i + 1], newMode, status: status === 'D' ? 'removed' : 'modified' });
  }
  const guardrails = guardrailPathsTouched(changes);
  if (guardrails.length > 0) return { problem: `it changed ${plural(guardrails.length, 'guardrail file')}`, paths: guardrails };
  const links = changes.filter(change => change.status !== 'removed' && [SYMLINK_MODE, SUBMODULE_MODE].includes(change.newMode));
  if (links.length > 0) return { problem: `it committed ${plural(links.length, 'symlink or submodule')}`, paths: links.map(change => change.filename) };
  const factory = changes.filter(change => change.status !== 'removed' && normalisePath(change.filename).startsWith('.factory/') && change.filename !== PROGRESS_NOTE);
  if (factory.length > 0) return { problem: `it committed ${plural(factory.length, 'factory file')} other than the progress note`, paths: factory.map(change => change.filename) };

  const progressNote = git(repo, ['ls-tree', '--name-only', head, '--', PROGRESS_NOTE]).trim() === PROGRESS_NOTE;
  return { head, commits, progressNote };
}

/**
 * Every patch the agent's commits hold, so a secret committed and later removed is still found, with
 * each commit's raw headers: the author and committer are the agent's to choose and get pushed too. git
 * leaves a merge's own changes out unless told otherwise.
 */
export const commitPatches = (repo, baseSha, head) =>
  git(repo, ['log', '-p', '--diff-merges=separate', '--text', '--no-ext-diff', '--no-textconv', '--no-show-signature', '--format=raw', `${baseSha}..${head}`]);

export const failureComment = (problem, pushed, env = {}) => withTranscriptNote(
  `The implementer's run didn't finish: ${problem}. ` +
  (pushed ? 'Its commits are on the draft PR. ' : 'Nothing was pushed. ') +
  'Re-apply `ready` to run it again, or check the workflow run.', env);

export const UNCOMMITTED_NOTE = 'The agent left uncommitted changes, so the workflow\'s test run didn\'t test what was pushed, and the PR is a draft.';

// Files the test run saw but the push won't carry: changes outside the run outputs that weren't committed.
// --ignore-submodules=dirty still shows a staged or changed gitlink, but never makes git go into a
// nested repo, where its own config (a clean filter) would run on the host; `none` would.
export function uncommitted(repo) {
  const fields = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=dirty']).split('\0');
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].length < 4) continue;
    paths.push(fields[i].slice(3));
    // A rename or copy is followed by the path it came from, a field of its own. (A rename into the
    // run outputs never gets here: readOutputs refuses any file there it doesn't expect.)
    if (/^[RC]/.test(fields[i])) paths.push(fields[++i] ?? '');
  }
  return paths.some(file => !normalisePath(file).startsWith('.factory/run/'));
}

// A fix run that changed nothing while the workflow's build and tests pass may have met a failure on GitHub
// or the runner, or one in coverage or mutation testing, which this run doesn't check. It still fails, so
// it's never mistaken for a fix, but the comment doesn't send the owner to `ready` for finished work.
export const NOTHING_CHANGED_NOTE = 'The fix run changed nothing, and the workflow\'s own build and tests pass. It doesn\'t ' +
  'check coverage or mutation testing, so Build may have failed there or on GitHub\'s side. Re-run the failed Build ' +
  'jobs; if they fail again, the PR is yours.';

export const FAILED_TESTS_NOTE = 'The workflow\'s own test run didn\'t pass after the agent finished, so the PR is a draft.';

// The problems name only identifiers and line numbers; the PR description they come from was scanned for secrets.
export const citationsNote = problems => 'The PR description\'s Scenarios list doesn\'t cite an existing test method on every ' +
  `line, so the PR is a draft: ${problems.join('; ')}.`;

/**
 * Decides the plan. Returns { plan, lines }, the lines for the job log. `outputs` and `dirty` are read
 * from the agent's checkout, unless the caller works from what the agent's job handed over.
 */
export function decide({ repo, baseSha, runKind = 'implement', agentOutcome, testsOutcome, secretValues, transcript = {},
  outputs: agentOutputs = () => readOutputs(repo), dirty: leftUncommitted = () => uncommitted(repo) }) {
  let commits = {};
  const fail = (problem, push, extraLines = []) => ({
    plan: { head: commits.head ?? null, push, pr: push ? { draft: true, body: null } : null, comment: failureComment(problem, push, transcript), outcome: null },
    lines: [`::error::${problem}.`, ...extraLines],
  });

  commits = checkCommits(repo, baseSha);
  if (commits.problem) {
    const paths = commits.paths ?? [];
    // The JSON quotes, not the indent, keep a path from starting a workflow command: the runner strips
    // leading whitespace.
    const shown = findSecrets(paths.join('\n'), secretValues).length === 0 ? paths.map(name => `  ${JSON.stringify(name)}`) : ['  (paths not shown: they looked like they held a secret)'];
    return fail(commits.problem, false, shown);
  }
  const secrets = findSecrets(commitPatches(repo, baseSha, commits.head), secretValues);
  if (secrets.length > 0) return fail(`its commits looked like they held ${[...new Set(secrets)].join(' and ')}`, false);

  const pushable = commits.commits > 0;
  if (agentOutcome !== 'success') return fail('the agent run failed or reached its turn cap', pushable);
  const outputs = agentOutputs();
  if (outputs.problem) return fail(outputs.problem, pushable);
  const found = findSecrets(`${outputs.prBody}\n${outputs.comment}`, secretValues);
  if (found.length > 0) return fail(`its PR description or comment looked like it held ${[...new Set(found)].join(' and ')}`, pushable);

  const done = outputs.outcome === 'done';
  if (done && commits.progressNote) return fail('it ended done but left the progress note committed', pushable);
  if (!done && !commits.progressNote) return fail(`it ended ${outputs.outcome} without committing the progress note`, pushable);
  if (!pushable && runKind === 'fix' && done && testsOutcome === 'success' && !leftUncommitted()) {
    return {
      plan: { head: null, push: false, pr: null, comment: `${outputs.comment}\n\n${withTranscriptNote(NOTHING_CHANGED_NOTE, transcript)}`, outcome: null },
      lines: ['::error::The fix run ended done with no commits, though the workflow\'s build and tests pass.'],
    };
  }
  if (!pushable) return fail(`it ended ${outputs.outcome} with no commits`, false);

  const dirty = done && leftUncommitted();
  const testsFailed = done && (testsOutcome !== 'success' || dirty);
  const citations = done ? citationProblems(outputs.prBody, testMethodNames(repo, commits.head)) : [];
  const notes = [testsFailed && (dirty ? UNCOMMITTED_NOTE : FAILED_TESTS_NOTE), citations.length > 0 && citationsNote(citations)].filter(Boolean);
  return {
    plan: {
      head: commits.head,
      push: true,
      pr: { draft: !done || notes.length > 0, body: outputs.prBody },
      comment: [outputs.comment, ...notes].join('\n\n'),
      outcome: outputs.outcome,
    },
    lines: [
      `Planned: ${outputs.outcome}, ${plural(commits.commits, 'commit')}${testsFailed ? ', tests failed' : ''}${citations.length > 0 ? ', Scenarios citations failed' : ''}${notes.length > 0 ? ', so a draft' : ''}.`,
      ...citations.map(problem => `::warning::${problem}.`),
    ],
  };
}

await runIfMain(import.meta.url, env => {
  const [planFile] = process.argv.slice(2);
  if (!planFile) throw new Error('Usage: implement-plan.mjs <plan file>');
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be the absolute path of the checkout.');
  if (!/^\d+$/.test(env.FACTORY_ISSUE ?? '')) throw new Error(`FACTORY_ISSUE must be an issue number, not "${env.FACTORY_ISSUE}".`);
  if (!RUN_KINDS.includes(env.FACTORY_RUN_KIND)) throw new Error(`FACTORY_RUN_KIND must be one of ${RUN_KINDS.join(', ')}, not "${env.FACTORY_RUN_KIND}".`);
  const { plan, lines } = decide({
    repo: env.FACTORY_REPO,
    baseSha: env.FACTORY_BASE_SHA,
    runKind: env.FACTORY_RUN_KIND,
    agentOutcome: env.AGENT_OUTCOME,
    testsOutcome: env.TESTS_OUTCOME,
    secretValues: knownSecrets(env.SECRET_VALUES),
    transcript: env,
  });
  // wx: a file already at the path is someone else's, so writing fails rather than replacing it.
  fs.writeFileSync(planFile, `${JSON.stringify({ issue: Number(env.FACTORY_ISSUE), ...plan }, null, 2)}\n`, { flag: 'wx' });
  // The plan step passes whenever it decided; implement-post reads the plan to know what happened.
  return { passed: true, lines };
});
