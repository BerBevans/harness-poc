// Prepares the implementer's branch before the agent starts, and writes its input.
//
// If `factory/issue-<issue>` exists on the remote, the run resumes it and merges main in as a merge
// commit, so nothing is rewritten; otherwise the branch starts from main. Either way the workflow then
// commits the spec, the issue body above the original request, to `docs/specs/<issue>-<slug>.md`, so a
// resumed run picks up answers written into the spec. The commit after that is the base the agent's
// commits must sit on top of.
//
// `.factory/run/input.md` tells the agent the issue, the spec's path, whether the run resumes, and the
// "Depends on" line from the original request's "Order and dependencies" section, or says it wasn't
// found, and whether the owner approved the size (FACTORY_SIZE_APPROVED, from the trigger). It is never
// committed (the product ignores `.factory/run/`).
//
// A merge conflict, an issue with no spec or more than one spec copy stops the run before the agent
// starts: the script writes a plan for implement-post.mjs that pushes nothing and posts a fixed
// failure comment, and sets prepared=false. Anything unexpected throws, and the post step's own
// failure comment covers it.
//
// Usage: node branch-prep.mjs <plan file>
// Environment: FACTORY_REPO (absolute; a full-history checkout with no credentials), FACTORY_ISSUE,
// FACTORY_SIZE_APPROVED (true when the owner approved the issue's size),
// GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (issues read), GITHUB_OUTPUT.
// Writes prepared=true, base-sha=<the commit the agent starts from> and main-sha=<the main commit merged
// in> to GITHUB_OUTPUT, or prepared=false and stopped=<the plan, as JSON>. The agent's commits must sit on top of base-sha. main-sha is
// the trusted commit: the hooks, the build image pin, the line count and the product's CLAUDE.md come
// from it, since a resumed branch's own commits are the agent's.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { branchName } from './implement-post.mjs';
import { failureComment } from './implement-plan.mjs';
import { getJson, runIfMain } from './lib/pull-request.mjs';
import { END, START, specFromBody } from './lib/spec-body.mjs';
import { git } from './pr-lines.mjs';
import { IMPLEMENTER_STOP, LIMIT, specCopyPath } from './pr-size.mjs';

export const MAIN_BRANCH = 'main';
export const INPUT_FILE = '.factory/run/input.md';
export const DEPENDS_ON_MISSING = 'not found in the original request';

// The identity of the commits the workflow makes. The .invalid domain can never belong to a GitHub
// account, so the commits are attributed to nobody.
export const FACTORY_IDENTITY = { name: 'factory-implementer', email: 'factory-implementer@factory.invalid' };
const identityEnvironment = {
  GIT_AUTHOR_NAME: FACTORY_IDENTITY.name, GIT_AUTHOR_EMAIL: FACTORY_IDENTITY.email,
  GIT_COMMITTER_NAME: FACTORY_IDENTITY.name, GIT_COMMITTER_EMAIL: FACTORY_IDENTITY.email,
};

const MAX_SLUG = 50;
const MAX_DEPENDS_ON = 500;

/** The title as a path segment: lower case letters, digits and single hyphens, at most 50 characters. */
export function slugFor(title) {
  const words = String(title ?? '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return words.slice(0, MAX_SLUG).replace(/-+$/, '') || 'spec';
}

// Text written into input.md on one line: control characters, newlines included, become spaces.
const oneLine = text => text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/** The text after "Depends on:" in the original request's "Order and dependencies" section, or null. */
export function dependsOnLine(body) {
  const text = String(body ?? '').replace(/\r\n?/g, '\n');
  const start = text.indexOf(START);
  const end = text.indexOf(END, start);
  if (start < 0 || end < 0) return null;
  const request = text.slice(start + START.length, end);
  const section = request.match(/^##[ \t]+Order and dependencies[ \t]*\n([\s\S]*?)(?=^##[ \t]|(?![\s\S]))/im)?.[1];
  const value = section?.match(/^[ \t]*[-*][ \t]+Depends on:[ \t]*(.*)$/im)?.[1];
  const line = value === undefined ? '' : oneLine(value);
  return line === '' ? null : line.slice(0, MAX_DEPENDS_ON);
}

export function inputText({ issue, title, specPath, resumed, dependsOn, sizeApproved = false }) {
  return [
    '# Implementer run',
    '',
    `- Issue: #${issue}, "${oneLine(String(title ?? ''))}"`,
    `- Spec: \`${specPath}\``,
    `- Run: ${resumed
      ? `resumes an earlier run: \`${branchName(issue)}\` already existed, and the workflow merged ${MAIN_BRANCH} into it`
      : `the first run: \`${branchName(issue)}\` starts from ${MAIN_BRANCH}`}`,
    `- Depends on: ${dependsOn ?? DEPENDS_ON_MISSING}`,
    `- Size: ${sizeApproved
      ? `the owner approved up to ${LIMIT} lines, so stop only above ${LIMIT}, not at ${IMPLEMENTER_STOP}`
      : `no approval above the usual stop at ${IMPLEMENTER_STOP} lines`}`,
    '',
  ].join('\n');
}

// The commit a remote-tracking branch points at, or null if there's no such branch.
const remoteCommit = (repo, branch) =>
  git(repo, ['for-each-ref', '--format=%(objectname)', `refs/remotes/origin/${branch}`]).trim() || null;

// Refuses a path whose existing parts aren't plain folders, or whose last part isn't a plain file, so
// a committed symlink can't send a write elsewhere.
function checkPlainPath(repo, relative) {
  const parts = relative.split('/');
  for (let i = 1; i <= parts.length; i++) {
    let stat;
    try {
      stat = fs.lstatSync(path.join(repo, ...parts.slice(0, i)));
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    const isLast = i === parts.length;
    if (isLast ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`${parts.slice(0, i).join('/')} isn't a plain ${isLast ? 'file' : 'folder'}, so the workflow won't write through it.`);
    }
  }
}

/** The spec copy's path: the one already on the branch, or a new one from the title. */
function specCopyFor(repo, issue, title) {
  const pattern = specCopyPath(issue);
  const copies = git(repo, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', 'docs/specs/']).split('\0').filter(name => pattern.test(name));
  if (copies.length > 1) return { problem: `the branch holds ${copies.length} spec copies for #${issue}, so the workflow can't tell which to update` };
  return { specPath: copies[0] ?? `docs/specs/${issue}-${slugFor(title)}.md` };
}

/**
 * Checks out the branch, merges main into a resumed one, commits the spec copy if it changed, and
 * writes the input. Returns { baseSha, mainSha, resumed, specPath, lines }, or { problem } to stop the run.
 */
export function prepare({ repo, issue: { number, title, body }, sizeApproved = false }) {
  if (fs.existsSync(path.join(repo, '.git', 'shallow'))) {
    throw new Error('The checkout is shallow; check out with fetch-depth: 0, or the merge and the push can fail.');
  }
  const spec = specFromBody(body);
  if (spec === null) return { problem: 'the issue has no spec above its original request' };

  const branch = branchName(number);
  const main = remoteCommit(repo, MAIN_BRANCH);
  if (!main) throw new Error(`origin/${MAIN_BRANCH} isn't in the checkout; check out with fetch-depth: 0.`);
  const existing = remoteCommit(repo, branch);
  const resumed = existing !== null;
  const lines = [];

  git(repo, ['checkout', '--quiet', '-B', branch, existing ?? main]);
  if (resumed) {
    try {
      git(repo, ['merge', '--quiet', '--no-ff', '--no-edit', '-m', `Merge ${MAIN_BRANCH} into ${branch}`, main], identityEnvironment);
    } catch (error) {
      const conflicted = git(repo, ['ls-files', '--unmerged']).trim() !== '';
      if (!conflicted) throw error;
      git(repo, ['merge', '--abort']);
      return { problem: `merging ${MAIN_BRANCH} into \`${branch}\` conflicted, so the owner needs to resolve it on the branch` };
    }
    lines.push(`Resumed ${branch} and merged ${MAIN_BRANCH} into it.`);
  } else {
    lines.push(`Started ${branch} from ${MAIN_BRANCH}.`);
  }

  const copy = specCopyFor(repo, number, title);
  if (copy.problem) return { problem: copy.problem };
  const { specPath } = copy;
  checkPlainPath(repo, specPath);
  // Compared and staged with plumbing, never through the worktree: the branch's own .gitattributes
  // (line endings, encoding, ident) and .gitignore are the agent's to write, and would otherwise
  // change what's committed or make an unchanged copy look changed.
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-prep-'));
  let blob;
  try {
    fs.writeFileSync(path.join(temp, 'spec.md'), spec);
    blob = git(repo, ['hash-object', '-w', '--no-filters', '--', path.join(temp, 'spec.md')]).trim();
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  const committed = git(repo, ['ls-tree', '--format=%(objectmode) %(objectname)', 'HEAD', '--', specPath]).trim();
  if (committed !== `100644 ${blob}`) {
    git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${specPath}`]);
    git(repo, ['commit', '--quiet', '-m', `Copy the spec for #${number} from the issue`], identityEnvironment);
    // The agent reads the copy from the worktree; checkout writes it as the branch's attributes say.
    fs.mkdirSync(path.join(repo, path.dirname(specPath)), { recursive: true });
    git(repo, ['checkout', 'HEAD', '--', specPath]);
    lines.push(`Committed the spec to ${specPath}.`);
  } else {
    lines.push(`${specPath} already matches the issue's spec.`);
  }

  checkPlainPath(repo, INPUT_FILE);
  fs.mkdirSync(path.join(repo, path.dirname(INPUT_FILE)), { recursive: true });
  const dependsOn = dependsOnLine(body);
  fs.writeFileSync(path.join(repo, INPUT_FILE), inputText({ issue: number, title, specPath, resumed, dependsOn, sizeApproved }), { flag: 'wx' });
  if (dependsOn === null) lines.push(`::warning::The original request has no "Depends on" line; ${INPUT_FILE} says so.`);

  const baseSha = git(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  return { baseSha, mainSha: main, resumed, specPath, lines };
}

/** The plan for implement-post.mjs when preparation stops the run: nothing pushed, a fixed comment. */
export const stoppedPlan = (issue, problem) =>
  ({ issue, head: null, push: false, pr: null, comment: failureComment(problem, false), outcome: null });

/** What the step tells the later ones. A stopped run's plan goes to a job with none of this one's files. */
export const stepOutputs = (issue, result) => (result.problem
  ? `prepared=false\nstopped=${JSON.stringify(stoppedPlan(issue, result.problem))}\n`
  : `prepared=true\nbase-sha=${result.baseSha}\nmain-sha=${result.mainSha}\n`);

await runIfMain(import.meta.url, async env => {
  const [planFile] = process.argv.slice(2);
  if (!planFile) throw new Error('Usage: branch-prep.mjs <plan file>');
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be the absolute path of the checkout.');
  if (!/^\d+$/.test(env.FACTORY_ISSUE ?? '')) throw new Error(`FACTORY_ISSUE must be an issue number, not "${env.FACTORY_ISSUE}".`);
  const number = Number(env.FACTORY_ISSUE);
  const issue = await getJson(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues/${number}`, env.GITHUB_TOKEN);
  if (issue.number !== number) throw new Error(`The API returned issue ${issue.number}, not #${number}.`);

  const result = prepare({ repo: env.FACTORY_REPO, issue, sizeApproved: env.FACTORY_SIZE_APPROVED === 'true' });
  fs.appendFileSync(env.GITHUB_OUTPUT, stepOutputs(number, result));
  if (result.problem) {
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    fs.writeFileSync(planFile, `${JSON.stringify(stoppedPlan(number, result.problem), null, 2)}\n`, { flag: 'wx' });
    return { passed: true, lines: [`::error::Stopped before the agent: ${result.problem}.`] };
  }
  return { passed: true, lines: result.lines };
});
