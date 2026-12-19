// Runs a factory PR's holdout tests in the private holdout repo and reports only whether they passed.
// This job's log is public, so it never reads the private run's jobs or logs, only its conclusion.
//
// A label event must not turn a failed holdout into a pass, so the check never skips a factory PR: it
// takes the newest run for the same PR and commit if there is one. A push has a new commit, so it starts a
// run; so does rerunning this job, which is how a corrected holdout gets a new result.
//
// Usage: node holdout-check.mjs
// Environment: HOLDOUT_REPOSITORY (owner/name), HOLDOUT_TOKEN (actions write there;
// not needed when the PR isn't the factory's), GITHUB_EVENT_NAME (pull_request_target),
// GITHUB_EVENT_PATH, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT.

import { readFileSync } from 'node:fs';
import { getJson, runIfMain } from './lib/pull-request.mjs';

// The holdout repo's workflow file, the branch whose copy runs, and its run name, which starts "Holdouts ".
const WORKFLOW = 'holdouts.yml';
const BRANCH = 'main';
const RUN_NAME = 'Holdouts ';

const POLL_MS = 10_000;
const APPEAR_LIMIT_MS = 3 * 60_000;
const FINISH_LIMIT_MS = 35 * 60_000;

const FACTORY_BRANCH = /^factory\/issue-(\d+)/;

/** True for a PR from one of the repo's own factory branches. A fork's branch of the same name isn't. */
export const isFactoryPr = (pr, repository) =>
  pr.head.repo?.full_name === repository && FACTORY_BRANCH.test(pr.head.ref);

/** Resolves to { passed, lines }. */
export async function run({
  env, readEvent = path => JSON.parse(readFileSync(path, 'utf8')), fetchImpl = fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now,
}) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request_target') {
    throw new Error(`The holdout check must run on pull_request_target, not ${env.GITHUB_EVENT_NAME}: on pull_request, a PR could change the workflow and read its token.`);
  }
  const pr = readEvent(env.GITHUB_EVENT_PATH).pull_request;
  if (!isFactoryPr(pr, env.GITHUB_REPOSITORY)) return { passed: true, lines: ['Not a factory PR, so it has no holdouts.'] };
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.HOLDOUT_REPOSITORY ?? '')) throw new Error('HOLDOUT_REPOSITORY must be owner/name.');
  if (!env.HOLDOUT_TOKEN) throw new Error('HOLDOUT_TOKEN is empty, so the holdouts can\'t be started.');

  const workflowUrl = `${env.GITHUB_API_URL}/repos/${env.HOLDOUT_REPOSITORY}/actions/workflows/${WORKFLOW}`;
  // Newest first, as the API returns them. Only the branch this check starts counts: a dispatch can run
  // any branch's copy of the workflow and tests.
  const findRun = async prefix => {
    const url = `${workflowUrl}/runs?event=workflow_dispatch&branch=${BRANCH}&per_page=100`;
    const { workflow_runs: runs } = await getJson(url, env.HOLDOUT_TOKEN, fetchImpl);
    return runs.find(candidate => candidate.display_title.startsWith(prefix));
  };

  const commitKey = `pr-${pr.number}-${pr.head.sha}-`;
  let prefix = RUN_NAME + commitKey;
  let found = env.GITHUB_RUN_ATTEMPT === '1' ? await findRun(prefix) : undefined;
  if (!found) {
    const request = `${commitKey}${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
    prefix = RUN_NAME + request;
    const response = await fetchImpl(`${workflowUrl}/dispatches`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.HOLDOUT_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: BRANCH, inputs: { request, sha: pr.head.sha, issue: FACTORY_BRANCH.exec(pr.head.ref)[1] } }),
    });
    if (!response.ok) throw new Error(`GitHub API returned ${response.status} starting the holdouts.`);
  }

  const started = now();
  while (found?.status !== 'completed') {
    const waited = now() - started;
    if (!found && waited > APPEAR_LIMIT_MS) throw new Error('The holdout run was asked for but never appeared.');
    if (waited > FINISH_LIMIT_MS) throw new Error('The holdout run didn\'t finish in time.');
    await sleep(POLL_MS);
    found = await findRun(prefix) ?? found;
  }

  const details = `Details, for the owner only: ${found.html_url}`;
  if (found.conclusion === 'success') return { passed: true, lines: ['The holdouts passed.', details] };
  const problem = found.conclusion === 'failure' ? 'The holdouts failed.' : `The holdout run ended as ${found.conclusion}, so there is no result.`;
  return { passed: false, lines: [`::error::${problem}`, details] };
}

await runIfMain(import.meta.url, env => run({ env }));
