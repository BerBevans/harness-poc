// Decides whether a failed Build on a factory PR starts a fix run: the implementer, sent back to its own
// branch with the failing checks as input. It runs on workflow_run, so the workflow is main's copy and
// nothing on the PR's branch can change this decision.
//
// A fix run starts only when every one of these holds:
// - the fix loop isn't switched off (FACTORY_FIX_LOOP=off);
// - Build failed on a pull_request event, on factory/issue-<n> in this repo;
// - the issue is open, opened by the owner, and hasn't got `ready` (an implementer run is due);
// - its one open PR's head is still the commit Build failed on;
// - the implementer App's latest run marker (lib/run-marker.mjs) says it pushed that commit and ended
//   done, so the owner's own pushes and blocked or too-big runs are left for the owner;
// - no fix run since the owner last applied `ready` has had that commit, and fewer than MAX_FIX_RUNS
//   attempts have run in all.
//
// Attempts are counted from this workflow's own runs, not from comments, so a fix run that posted
// nothing (cancelled, timed out, failed its integrity check) still counts, and so does every re-run
// attempt. A workflow_run job's own head is main's commit, so each run's name carries the PR's head:
// the workflow must set run-name to FIX_RUN_NAME's format.
//
// Usage: node fix-trigger.mjs
// Environment: FACTORY_FIX_LOOP, OWNER_USER_IDS, IMPLEMENTER_APP_SLUG, GITHUB_EVENT_NAME,
// GITHUB_EVENT_PATH, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_TOKEN
// (actions, issues and pull requests read), GITHUB_OUTPUT.
// Writes run=true, issue=<n>, pr=<number> and head=<sha> to GITHUB_OUTPUT when a fix run should start,
// else run=false.

import fs from 'node:fs';
import { fetchComments } from './factory-trigger.mjs';
import { fetchIssueEvents } from './lib/override-label.mjs';
import { getJson, parseUserIds, runIfMain } from './lib/pull-request.mjs';
import { readRunMarker } from './lib/run-marker.mjs';

export const MAX_FIX_RUNS = 2;
const READY_LABEL = 'ready';
const BRANCH = /^factory\/issue-(\d+)$/;
const SHA = /^[0-9a-f]{40}$/;
const PAGE_SIZE = 100;
const MAX_PAGES = 30;

/** The run name the fix workflow must use: `run-name: Fix ${{ ...head_branch }} at ${{ ...head_sha }}`. */
export const FIX_RUN_NAME = /^Fix factory\/issue-(\d+) at ([0-9a-f]{40})$/;

const skip = reason => ({ run: false, reason });
const hasLabel = (issue, label) => (issue.labels ?? []).some(l => (l.name ?? l).toLowerCase() === label);

/** Checks the event alone. Returns { run: false, reason }, or { run: true, issue, head }. */
export function decideEvent({ event, repository, loopSetting }) {
  if (String(loopSetting ?? '').trim().toLowerCase() === 'off') return skip('The fix loop is switched off (FACTORY_FIX_LOOP=off).');
  const run = event.workflow_run;
  if (!run) return skip('The event has no workflow run.');
  if (run.conclusion !== 'failure') return skip(`Build ended ${run.conclusion}, not failure.`);
  if (run.event !== 'pull_request') return skip(`Build ran on ${run.event}, not a pull request.`);
  const branch = String(run.head_branch ?? '').match(BRANCH);
  if (!branch) return skip(`${run.head_branch} isn't a factory branch.`);
  if (run.head_repository?.full_name !== repository) return skip(`${run.head_branch} is from ${run.head_repository?.full_name}, not this repo.`);
  if (!SHA.test(run.head_sha ?? '')) throw new Error(`The workflow run's head "${run.head_sha}" isn't a commit SHA.`);
  return { run: true, issue: Number(branch[1]), head: run.head_sha };
}

/** When an owner last applied `ready`, or null if no owner ever has. */
export function lastReadyAt(events, ownerUserIds) {
  const applied = events.filter(e => e.event === 'labeled' && e.label?.name?.toLowerCase() === READY_LABEL && ownerUserIds.includes(e.actor?.id));
  return applied.at(-1)?.created_at ?? null;
}

/** The implementer App's latest run marker on the issue, or null. Only the App's comments count. */
export function latestMarker(comments, appSlug) {
  const login = `${appSlug}[bot]`;
  const markers = comments
    .filter(comment => comment.user?.type === 'Bot' && comment.user?.login === login)
    .map(comment => readRunMarker(comment.body))
    .filter(Boolean);
  return markers.at(-1) ?? null;
}

/**
 * The fix attempts this issue has had since `since`: every run of this workflow named for the issue,
 * each attempt of a re-run counted, plus this run's earlier attempts. Returns { attempts, heads }.
 */
export function pastAttempts({ runs, issue, since, currentRunId, currentAttempt }) {
  let attempts = currentAttempt - 1;
  const heads = new Set();
  for (const run of runs) {
    const name = String(run.display_title ?? '').match(FIX_RUN_NAME);
    if (!name || Number(name[1]) !== issue || run.created_at < since) continue;
    if (run.id === currentRunId) {
      if (currentAttempt > 1) heads.add(name[2]);
      continue;
    }
    attempts += Math.max(1, Number(run.run_attempt) || 1);
    heads.add(name[2]);
  }
  return { attempts, heads };
}

/** Decides from what the API said. Returns { run, reason }. */
export function decideFix({ issue, number, head, ownerUserIds, pulls, comments, events, runs, appSlug, currentRunId, currentAttempt }) {
  if (!ownerUserIds.includes(issue.user?.id)) return skip(`#${number} was opened by ${issue.user?.login}, not the owner.`);
  if (issue.state !== 'open') return skip(`#${number} is ${issue.state}.`);
  if (hasLabel(issue, READY_LABEL)) return skip(`#${number} has ${READY_LABEL}, so an implementer run is due anyway.`);
  if (pulls.length !== 1) return skip(`factory/issue-${number} has ${pulls.length} open PRs, not one.`);
  const [pr] = pulls;
  if (pr.head?.sha !== head) return skip(`PR #${pr.number} has moved on from ${head} to ${pr.head?.sha}.`);

  const marker = latestMarker(comments, appSlug);
  if (!marker) return skip(`#${number} has no run marker from the implementer App.`);
  if (marker.head !== head) return skip(`The implementer's latest run didn't push ${head}, so someone else did, or it pushed nothing.`);
  if (marker.outcome !== 'done') return skip(`The implementer's latest run ended ${marker.outcome}, which is the owner's to answer.`);

  const since = lastReadyAt(events, ownerUserIds);
  if (!since) return skip(`No owner has applied ${READY_LABEL} to #${number}.`);
  const { attempts, heads } = pastAttempts({ runs, issue: number, since, currentRunId, currentAttempt });
  if (heads.has(head)) return skip(`${head} has already had a fix run.`);
  if (attempts >= MAX_FIX_RUNS) return skip(`#${number} has had ${attempts} fix attempts since ${READY_LABEL} was last applied, the most allowed.`);
  return { run: true, reason: `Build failed on PR #${pr.number} at ${head}: fix attempt ${attempts + 1} of ${MAX_FIX_RUNS}.`, pr: pr.number };
}

/** This workflow's runs on workflow_run events created since `since`, newest first. */
export async function fetchFixRuns({ apiUrl, repository, token, fetchImpl, workflowId, since }) {
  const runs = [];
  const created = encodeURIComponent(`>=${since}`);
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { workflow_runs: batch = [] } = await getJson(
      `${apiUrl}/repos/${repository}/actions/workflows/${workflowId}/runs?event=workflow_run&created=${created}&per_page=${PAGE_SIZE}&page=${page}`,
      token, fetchImpl);
    runs.push(...batch);
    if (batch.length < PAGE_SIZE) return runs;
  }
  throw new Error(`The fix workflow has more than ${PAGE_SIZE * MAX_PAGES} runs since ${since}, so attempts can't be counted.`);
}

/** Decides from the Actions environment. Resolves to { passed, lines, outputs }. */
export async function run({ env, fetchImpl = fetch, readEvent = file => JSON.parse(fs.readFileSync(file, 'utf8')) }) {
  if (env.GITHUB_EVENT_NAME !== 'workflow_run') throw new Error(`The fix trigger must run on workflow_run, not ${env.GITHUB_EVENT_NAME}.`);
  const ownerUserIds = parseUserIds(env.OWNER_USER_IDS, 'OWNER_USER_IDS');
  const appSlug = env.IMPLEMENTER_APP_SLUG ?? '';
  if (!/^[a-z0-9][a-z0-9-]*$/.test(appSlug)) throw new Error(`IMPLEMENTER_APP_SLUG must be the implementer App's slug, not "${appSlug}".`);
  const currentRunId = Number(env.GITHUB_RUN_ID);
  const currentAttempt = Number(env.GITHUB_RUN_ATTEMPT);
  if (!Number.isInteger(currentRunId) || !Number.isInteger(currentAttempt) || currentAttempt < 1) {
    throw new Error('GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be set, so this run\'s own attempts can be counted.');
  }
  const stop = reason => ({ passed: true, lines: [`Not starting: ${reason}`], outputs: { run: 'false' } });

  const event = decideEvent({ event: readEvent(env.GITHUB_EVENT_PATH), repository: env.GITHUB_REPOSITORY, loopSetting: env.FACTORY_FIX_LOOP });
  if (!event.run) return stop(event.reason);

  const api = { apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl };
  const repoUrl = `${api.apiUrl}/repos/${api.repository}`;
  const owner = api.repository.split('/')[0];
  const [issue, pulls, comments, events, current] = await Promise.all([
    getJson(`${repoUrl}/issues/${event.issue}`, api.token, fetchImpl),
    getJson(`${repoUrl}/pulls?state=open&head=${encodeURIComponent(`${owner}:factory/issue-${event.issue}`)}`, api.token, fetchImpl),
    fetchComments({ ...api, number: event.issue }),
    fetchIssueEvents({ ...api, number: event.issue }),
    getJson(`${repoUrl}/actions/runs/${currentRunId}`, api.token, fetchImpl),
  ]);
  const since = lastReadyAt(events, ownerUserIds);
  const runs = since ? await fetchFixRuns({ ...api, workflowId: current.workflow_id, since }) : [];
  const decision = decideFix({
    issue, number: event.issue, head: event.head, ownerUserIds, pulls, comments, events, runs, appSlug, currentRunId, currentAttempt,
  });
  if (!decision.run) return stop(decision.reason);
  return {
    passed: true,
    lines: [decision.reason],
    outputs: { run: 'true', issue: String(event.issue), pr: String(decision.pr), head: event.head },
  };
}

await runIfMain(import.meta.url, async env => {
  const result = await run({ env });
  const outputs = Object.entries(result.outputs).map(([key, value]) => `${key}=${value}\n`).join('');
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, outputs);
  return result;
});
