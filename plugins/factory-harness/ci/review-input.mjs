// Decides whether a pull request event starts a review, and builds the reviewer's input.
//
// The reviewer reviews factory PRs only: a branch named factory/issue-<n> in this repo, never a
// fork's, and never a draft, since the implementer leaves a stopped run's work on a draft PR. It
// judges the PR against the issue's spec as it is now, read from the API at run time, never against
// the copy the implementer committed. The issue must have been opened by the owner, since its author
// can edit its body. The PR's own description is the implementer's, so the reviewer doesn't get it.
//
// The checkout is the PR's merge commit, so the change under review is the merge commit against its
// first parent, the target branch it was merged with.
//
// Usage: node review-input.mjs <input file>
// Environment: OWNER_USER_IDS, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_API_URL,
// GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_TOKEN (issues read), GITHUB_OUTPUT.
// Writes run=true, issue, pr, base-sha (the merge commit's first parent) and head-sha (the PR's head)
// to GITHUB_OUTPUT when the review should start, else run=false. A factory PR whose issue can't be
// reviewed fails: a factory branch exists only for an owner's issue with a spec, and a review
// that silently doesn't happen is a gap in the record the reviewer's phases are judged on.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getJson, parseUserIds, runIfMain } from './lib/pull-request.mjs';
import { specFromBody } from './lib/spec-body.mjs';

export const ACTIONS = ['opened', 'reopened', 'ready_for_review', 'synchronize'];
const BRANCH = /^factory\/issue-([1-9]\d*)$/;

const skip = reason => ({ run: false, reason });

/** Decides from the event alone whether it starts a review. Returns { run, reason, issue }. */
export function decideReview({ eventName, event }) {
  const pr = event.pull_request;
  if (eventName !== 'pull_request' || !pr) return skip(`A ${eventName} event doesn't start a review.`);
  if (!ACTIONS.includes(event.action)) return skip(`A pull request ${event.action} event doesn't start a review.`);
  if (pr.draft) return skip(`#${pr.number} is a draft.`);
  if (pr.head?.repo?.full_name !== pr.base?.repo?.full_name) return skip(`#${pr.number} comes from another repo.`);
  const match = BRANCH.exec(pr.head?.ref ?? '');
  if (!match) return skip(`#${pr.number}'s branch, ${pr.head?.ref}, isn't a factory branch.`);
  return { run: true, reason: `#${pr.number} is the factory's PR for #${match[1]}.`, issue: Number(match[1]) };
}

/** Checks the issue and reads its spec. Returns { problem } or { spec }. */
export function issueSpec({ issue, ownerUserIds }) {
  if (!ownerUserIds.includes(issue.user?.id)) {
    return { problem: `#${issue.number} was opened by ${issue.user?.login}, who can edit its body. Only the owner's issues are reviewed.` };
  }
  const spec = specFromBody(issue.body);
  return spec ? { spec } : { problem: `#${issue.number} has no spec.` };
}

/** The reviewer's input, as Markdown. */
export function buildInput({ issue, pr, spec }) {
  return [
    `# Review of PR #${pr} for issue #${issue.number}: ${issue.title}`,
    '',
    'The change under review is `git diff HEAD^1 HEAD`: the PR merged into its target branch, against that branch.',
    'Its commits are `git log HEAD^1..HEAD^2`.',
    '',
    '## The issue\'s spec, as it is now',
    '',
    spec.trim(),
    '',
  ].join('\n');
}

/** Throws if any folder on the way to the input file is a symbolic link. */
export function refuseLinks(inputFile) {
  const parts = path.relative('.', path.dirname(inputFile)).split(path.sep);
  for (let i = 1; i <= parts.length; i++) {
    const folder = parts.slice(0, i).join(path.sep);
    if (fs.lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${folder} is a symbolic link in the PR.`);
  }
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

/** Decides, then builds the input file. Resolves to { passed, lines, outputs } for the action. */
export async function run({ inputFile, env, fetchImpl = fetch, readEvent = file => JSON.parse(fs.readFileSync(file, 'utf8')), revParse = rev => git('rev-parse', rev) }) {
  const ownerUserIds = parseUserIds(env.OWNER_USER_IDS, 'OWNER_USER_IDS');
  const event = readEvent(env.GITHUB_EVENT_PATH);
  const decision = decideReview({ eventName: env.GITHUB_EVENT_NAME, event });
  if (!decision.run) return { passed: true, lines: [`Not reviewing: ${decision.reason}`], outputs: { run: 'false' } };

  // The PR's merge commit, or the change under review isn't the PR.
  if (revParse('HEAD') !== env.GITHUB_SHA) throw new Error(`The checkout isn't the PR's merge commit, ${env.GITHUB_SHA}.`);
  const issue = await getJson(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues/${decision.issue}`, env.GITHUB_TOKEN, fetchImpl);
  const result = issueSpec({ issue, ownerUserIds });
  if (result.problem) return { passed: false, lines: [`::error::Can't review: ${result.problem}`], outputs: { run: 'false' } };

  // A run folder in the PR's own tree is the PR's, not the reviewer's: start from an empty one, and
  // never through a link the PR committed, which would point the removal outside the checkout.
  refuseLinks(inputFile);
  fs.rmSync(path.dirname(inputFile), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(inputFile), { recursive: true });
  const pr = event.pull_request.number;
  fs.writeFileSync(inputFile, buildInput({ issue, pr, spec: result.spec }));
  return {
    passed: true,
    lines: [decision.reason],
    outputs: { run: 'true', issue: String(issue.number), pr: String(pr), 'base-sha': revParse('HEAD^1'), 'head-sha': revParse('HEAD^2') },
  };
}

await runIfMain(import.meta.url, async env => {
  const [inputFile] = process.argv.slice(2);
  if (!inputFile) throw new Error('Usage: review-input.mjs <input file>');
  const result = await run({ inputFile, env });
  const outputs = Object.entries(result.outputs).map(([key, value]) => `${key}=${value}\n`).join('');
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, outputs);
  return result;
});
