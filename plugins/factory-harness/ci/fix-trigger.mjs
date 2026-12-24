// Decides whether a failed Build on a factory PR starts a fix run: the implementer, sent back to its own
// branch with the failing checks as input. It runs on workflow_run, so the workflow is main's copy and
// nothing on the PR's branch can change this decision.
//
// A fix run starts only when every one of these holds:
// - the fix loop isn't switched off (FACTORY_FIX_LOOP=off);
// - Build failed on a pull_request event, on factory/issue-<n> in this repo, and every job that failed
//   is one FIX_JOBS names (compile, tests, coverage, mutation): another job's failure, such as the
//   image build from a Dockerfile the agent can't touch, is the owner's;
// - the issue is open, opened by the owner, and hasn't got `ready` (an implementer run is due);
// - its one open PR's head is still the commit Build failed on;
// - the implementer App's latest run marker (lib/run-marker.mjs) says it pushed that commit and ended
//   done, so the owner's own pushes and blocked or too-big runs are left for the owner;
// - no fix run since the owner last applied `ready` has had that commit, and fewer than MAX_FIX_RUNS
//   attempts have run in all.
//
// Attempts are counted from this workflow's own runs, not from comments: every attempt of a job named in
// FIX_JOB_NAMES that a runner started, so a fix run that posted nothing (cancelled, timed out, failed its
// integrity check) still counts, and so does every re-run of the fix job itself. Runs whose fix job was skipped (Build passed,
// or this trigger said no) don't. A workflow_run job's own head is main's commit, so each run's name
// carries the PR's head: the workflow must set run-name to FIX_RUN_NAME's format.
//
// The workflow must also:
// - run this in a job before the fix job, which needs it and runs only on run=true;
// - hold a concurrency group of its own per branch for the whole run, so a second decision waits for the
//   first run's fix job and sees it. Never the implementer's group: every Build completion starts a
//   run, and a new pending run in a group cancels the older pending one, which could be the owner's
//   queued `ready` run;
// - have the fix job alone also hold the implementer's group, so only a run that decided yes waits
//   with it, and have the fix job check again that the issue hasn't got `ready` before it does
//   anything, since the owner could apply it while the job waits;
// - refuse a fix job whose GITHUB_RUN_ATTEMPT is above 1: "Re-run failed jobs" reuses this job's
//   outputs without deciding again.
//
// Known limits: a Build that fails before the implementer's comment is posted finds no marker and
// starts nothing; a flaky failure at a head that has also passed still starts a fix run.
//
// Usage: node fix-trigger.mjs, or node fix-trigger.mjs recheck in the fix job (see recheck below).
// Environment: FACTORY_FIX_LOOP, FIX_JOBS (the Build jobs a fix run may take, comma-separated),
// OWNER_USER_IDS, IMPLEMENTER_APP_SLUG, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_API_URL,
// GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT, GITHUB_TOKEN (actions, issues and pull
// requests read), GITHUB_OUTPUT. The recheck also reads FIX_ISSUE, FIX_HEAD, BUILD_RUN_ID and
// BUILD_RUN_ATTEMPT.
// Writes run=true, issue=<n>, pr=<number> and head=<sha> to GITHUB_OUTPUT when a fix run should start,
// else run=false, with notify=true, notice=cap|other-job, issue and head when the owner should be told
// (see fix-notice.mjs).

import fs from 'node:fs';
import { fetchComments, sizeApproved } from './factory-trigger.mjs';
import { fetchIssueEvents } from './lib/override-label.mjs';
import { getJson, parseUserIds, runIfMain } from './lib/pull-request.mjs';
import { readNoticeHead, readRunMarker } from './lib/run-marker.mjs';

export const MAX_FIX_RUNS = 2;
const READY_LABEL = 'ready';
const BRANCH = /^factory\/issue-(\d+)$/;
const SHA = /^[0-9a-f]{40}$/;
const PAGE_SIZE = 100;
// The runs list returns at most 1,000 results for a filtered search, then empty pages.
const MAX_RUNS = 1000;

/**
 * The jobs whose attempts count: the agent's job when the calling job, named Fix, uses implementer.yml, and
 * a job named Fix that uses the implement action, since a branch can have had fix runs of both kinds.
 */
export const FIX_JOB_NAMES = ['Fix / agent', 'Fix'];

/** The run name the fix workflow must use: `run-name: Fix ${{ ...head_branch }} at ${{ ...head_sha }}`. */
export const FIX_RUN_NAME = /^Fix factory\/issue-(\d+) at ([0-9a-f]{40})$/;

const skip = reason => ({ run: false, reason });
const hasLabel = (issue, label) => (issue.labels ?? []).some(l => (l.name ?? l).toLowerCase() === label);

/** Checks the event alone. Returns { run: false, reason }, or { run: true, issue, head }. */
export function decideEvent({ event, repository, loopSetting }) {
  const setting = String(loopSetting ?? '').trim().toLowerCase();
  // A kill switch fails loudly on a typo, rather than leaving the loop on.
  if (!['', 'on', 'off'].includes(setting)) throw new Error(`FACTORY_FIX_LOOP must be on, off or unset, not "${loopSetting}".`);
  if (setting === 'off') return skip('The fix loop is switched off (FACTORY_FIX_LOOP=off).');
  const run = event.workflow_run;
  if (!run) return skip('The event has no workflow run.');
  if (run.conclusion !== 'failure') return skip(`Build ended ${run.conclusion}, not failure.`);
  if (run.event !== 'pull_request') return skip(`Build ran on ${run.event}, not a pull request.`);
  const branch = String(run.head_branch ?? '').match(BRANCH);
  if (!branch) return skip(`${run.head_branch} isn't a factory branch.`);
  if (run.head_repository?.full_name !== repository) return skip(`${run.head_branch} is from ${run.head_repository?.full_name}, not this repo.`);
  if (!SHA.test(run.head_sha ?? '')) throw new Error(`The workflow run's head "${run.head_sha}" isn't a commit SHA.`);
  if (!Number.isInteger(run.id) || !Number.isInteger(run.run_attempt) || run.run_attempt < 1) throw new Error('The workflow run has no id or attempt number.');
  return { run: true, issue: Number(branch[1]), head: run.head_sha, runId: run.id, attempt: run.run_attempt };
}

const JOB_FAILED = ['failure', 'timed_out'];

/** Parses FIX_JOBS: job names, comma-separated. */
export function parseFixJobs(text) {
  const names = String(text ?? '').split(',').map(name => name.trim()).filter(Boolean);
  if (names.length === 0) throw new Error('FIX_JOBS is empty: name the Build jobs a fix run may take, such as Build, Mutation testing.');
  return names;
}

/** The failed jobs a fix run doesn't take. */
export const otherFailedJobs = (jobs, fixJobs) =>
  jobs.filter(job => JOB_FAILED.includes(job.conclusion) && !fixJobs.includes(job.name)).map(job => job.name);

/** Checks the failed Build attempt's jobs. Returns a reason to skip, or null when every failed job is one a fix run takes. */
export function failedJobsProblem(jobs, fixJobs) {
  const failed = jobs.filter(job => JOB_FAILED.includes(job.conclusion)).map(job => job.name);
  if (failed.length === 0) return 'no job failed in that Build attempt.';
  const others = otherFailedJobs(jobs, fixJobs);
  if (others.length > 0) return `${others.map(name => `"${name}"`).join(', ')} failed, which a fix run doesn't take: that's for the owner.`;
  return null;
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

/** The runs of this workflow named for the issue since `since`, each once. */
export function issueRuns(runs, issue, since) {
  const seen = new Set();
  return runs.filter(run => {
    const name = String(run.display_title ?? '').match(FIX_RUN_NAME);
    if (!name || Number(name[1]) !== issue || run.created_at < since || seen.has(run.id)) return false;
    seen.add(run.id);
    return true;
  });
}

/**
 * The fix attempts the issue's runs have had: each attempt of a FIX_JOB_NAMES job a runner started,
 * any conclusion, leaving out this run's current attempt. Re-running another job of a run lists its Fix
 * job again under the new attempt, with the old start time, so a start time counts once. jobsByRun maps
 * a run id to its jobs, every attempt included. Returns { attempts, heads }, the heads those attempts were on.
 */
export function pastAttempts({ runs, jobsByRun, currentRunId, currentAttempt }) {
  let attempts = 0;
  const heads = new Set();
  for (const run of runs) {
    const head = String(run.display_title).match(FIX_RUN_NAME)[2];
    const started = new Set();
    for (const job of jobsByRun.get(run.id) ?? []) {
      if (!FIX_JOB_NAMES.includes(job.name) || job.conclusion === 'skipped' || (job.steps ?? []).length === 0) continue;
      if (run.id === currentRunId && job.run_attempt >= currentAttempt) continue;
      if (started.has(job.started_at)) continue;
      started.add(job.started_at);
      attempts += 1;
      heads.add(head);
    }
  }
  return { attempts, heads };
}

/** Decides from what the API said. Returns { run, reason }. */
export function decideFix({ issue, number, head, ownerUserIds, pulls, comments, events, runs, jobsByRun, appSlug, currentRunId, currentAttempt }) {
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
  const { attempts, heads } = pastAttempts({ runs: issueRuns(runs, number, since), jobsByRun, currentRunId, currentAttempt });
  if (heads.has(head)) return skip(`${head} has already had a fix run.`);
  if (attempts >= MAX_FIX_RUNS) return { ...skip(`#${number} has had ${attempts} fix attempts since ${READY_LABEL} was last applied, the most allowed.`), notice: 'cap' };
  return { run: true, reason: `Build failed on PR #${pr.number} at ${head}: fix attempt ${attempts + 1} of ${MAX_FIX_RUNS}.`, pr: pr.number };
}

/**
 * The notice the owner should get when the loop doesn't run, or null. A failure in another job counts
 * only where the loop would otherwise have run or stopped at the cap: every other stop (blocked, not
 * the implementer's push, no owner ready, a head already tried) is the owner's already.
 */
export function noticeFor({ otherJobs, decision }) {
  const loopsTurn = decision.run || decision.notice === 'cap';
  if (otherJobs) return loopsTurn ? 'other-job' : null;
  return decision.notice === 'cap' ? 'cap' : null;
}

/** True when the implementer App has already posted the fix loop's notice for this head. */
export function noticePosted(comments, appSlug, head) {
  const login = `${appSlug}[bot]`;
  return comments.some(comment => comment.user?.type === 'Bot' && comment.user?.login === login && readNoticeHead(comment.body) === head);
}

/** This workflow's runs on workflow_run events created since `since`. Throws past what the API returns. */
export async function fetchFixRuns({ apiUrl, repository, token, fetchImpl, workflowId, since }) {
  const runs = [];
  const created = encodeURIComponent(`>=${since}`);
  for (let page = 1; ; page++) {
    if (page > MAX_RUNS / PAGE_SIZE) throw new Error(`The fix workflow has more than ${MAX_RUNS} runs since ${since}, more than the API lists, so attempts can't be counted.`);
    const { total_count: total = 0, workflow_runs: batch = [] } = await getJson(
      `${apiUrl}/repos/${repository}/actions/workflows/${workflowId}/runs?event=workflow_run&created=${created}&per_page=${PAGE_SIZE}&page=${page}`,
      token, fetchImpl);
    if (total > MAX_RUNS) throw new Error(`The fix workflow has ${total} runs since ${since}, more than the API lists, so attempts can't be counted.`);
    runs.push(...batch);
    if (batch.length < PAGE_SIZE) return runs;
  }
}

/** Each run's jobs, every attempt included. */
export async function fetchJobs({ apiUrl, repository, token, fetchImpl, runs }) {
  const jobsByRun = new Map();
  for (const run of runs) {
    const { total_count: total = 0, jobs = [] } = await getJson(
      `${apiUrl}/repos/${repository}/actions/runs/${run.id}/jobs?filter=all&per_page=${PAGE_SIZE}`, token, fetchImpl);
    if (total > jobs.length) throw new Error(`Run ${run.id} has more than ${PAGE_SIZE} jobs, so its fix attempts can't be counted.`);
    jobsByRun.set(run.id, jobs);
  }
  return jobsByRun;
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
  const fixJobs = parseFixJobs(env.FIX_JOBS);
  const stop = reason => ({ passed: true, lines: [`Not starting: ${reason}`], outputs: { run: 'false' } });

  const event = decideEvent({ event: readEvent(env.GITHUB_EVENT_PATH), repository: env.GITHUB_REPOSITORY, loopSetting: env.FACTORY_FIX_LOOP });
  if (!event.run) return stop(event.reason);

  const api = { apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl };
  const repoUrl = `${api.apiUrl}/repos/${api.repository}`;
  // The attempt that failed, not the latest: a re-run since may have passed.
  const build = await getJson(`${repoUrl}/actions/runs/${event.runId}/attempts/${event.attempt}/jobs?per_page=100`, api.token, fetchImpl);
  if ((build.total_count ?? 0) > (build.jobs ?? []).length) throw new Error(`Build run ${event.runId} has more jobs than one page holds, so its failures can't all be read.`);
  const jobsProblem = failedJobsProblem(build.jobs ?? [], fixJobs);
  const otherJobs = otherFailedJobs(build.jobs ?? [], fixJobs).length > 0;
  if (jobsProblem && !otherJobs) return stop(jobsProblem);
  const owner = api.repository.split('/')[0];
  const [issue, pulls, comments, events, current] = await Promise.all([
    getJson(`${repoUrl}/issues/${event.issue}`, api.token, fetchImpl),
    getJson(`${repoUrl}/pulls?state=open&head=${encodeURIComponent(`${owner}:factory/issue-${event.issue}`)}`, api.token, fetchImpl),
    fetchComments({ ...api, number: event.issue }),
    fetchIssueEvents({ ...api, number: event.issue }),
    // This run: its workflow id finds the other runs, and its earlier attempts count too.
    getJson(`${repoUrl}/actions/runs/${currentRunId}`, api.token, fetchImpl),
  ]);
  const since = lastReadyAt(events, ownerUserIds);
  const runs = since ? issueRuns([current, ...await fetchFixRuns({ ...api, workflowId: current.workflow_id, since })], event.issue, since) : [];
  const jobsByRun = await fetchJobs({ ...api, runs });
  const decision = decideFix({
    issue, number: event.issue, head: event.head, ownerUserIds, pulls, comments, events, runs, jobsByRun, appSlug, currentRunId, currentAttempt,
  });
  if (otherJobs || !decision.run) {
    // The owner hears when the loop stops on what would otherwise have been its turn: a done push whose
    // Build failed in a job it doesn't take, or the cap. Once per head.
    const notice = noticeFor({ otherJobs, decision });
    const reason = otherJobs ? jobsProblem : decision.reason;
    if (!notice) return stop(reason);
    if (noticePosted(comments, appSlug, event.head)) return stop(`${reason} The owner already has a notice for ${event.head}.`);
    return {
      passed: true,
      lines: [`Not starting: ${reason} Posting a notice for the owner.`],
      outputs: { run: 'false', notify: 'true', notice, issue: String(event.issue), head: event.head },
    };
  }
  return {
    passed: true,
    lines: [decision.reason],
    outputs: { run: 'true', issue: String(event.issue), pr: String(decision.pr), head: event.head },
  };
}

/**
 * The fix job's own check, just before it acts, from the API as it is now: a first attempt (a
 * "Re-run failed jobs" attempt would reuse the decision), and an issue still open, the owner's and
 * without `ready` (the owner may have applied it while the job waited), whose one open PR's head is
 * still FIX_HEAD, with no owner `ready` since the failed Build attempt finished (that run may have
 * gone first and pushed nothing). Resolves to { passed, lines, outputs } with run, issue and size-approved.
 */
export async function recheck({ env, fetchImpl = fetch }) {
  const stop = reason => ({ passed: true, lines: [`Not starting: ${reason}`], outputs: { run: 'false' } });
  if (env.GITHUB_RUN_ATTEMPT !== '1') return stop(`this is attempt ${env.GITHUB_RUN_ATTEMPT} of the run, and only the first one decided.`);
  if (!/^\d+$/.test(env.FIX_ISSUE ?? '')) throw new Error(`FIX_ISSUE must be an issue number, not "${env.FIX_ISSUE}".`);
  if (!SHA.test(env.FIX_HEAD ?? '')) throw new Error(`FIX_HEAD must be a commit SHA, not "${env.FIX_HEAD}".`);
  if (!/^\d+$/.test(env.BUILD_RUN_ID ?? '') || !/^[1-9]\d*$/.test(env.BUILD_RUN_ATTEMPT ?? '')) throw new Error('BUILD_RUN_ID and BUILD_RUN_ATTEMPT must name the failed Build attempt.');
  const ownerUserIds = parseUserIds(env.OWNER_USER_IDS, 'OWNER_USER_IDS');
  const number = Number(env.FIX_ISSUE);
  const api = { apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl, number };
  const repoUrl = `${api.apiUrl}/repos/${api.repository}`;
  const [issue, pulls, events, build] = await Promise.all([
    getJson(`${repoUrl}/issues/${number}`, api.token, fetchImpl),
    getJson(`${repoUrl}/pulls?state=open&head=${encodeURIComponent(`${api.repository.split('/')[0]}:factory/issue-${number}`)}`, api.token, fetchImpl),
    fetchIssueEvents(api),
    getJson(`${repoUrl}/actions/runs/${env.BUILD_RUN_ID}/attempts/${env.BUILD_RUN_ATTEMPT}`, api.token, fetchImpl),
  ]);
  if (!ownerUserIds.includes(issue.user?.id)) return stop(`#${number} was opened by ${issue.user?.login}, not the owner.`);
  if (issue.state !== 'open') return stop(`#${number} is ${issue.state}.`);
  if (hasLabel(issue, READY_LABEL)) return stop(`#${number} has ${READY_LABEL} now, so the implementer run it starts takes over.`);
  if (pulls.length !== 1 || pulls[0].head?.sha !== env.FIX_HEAD) return stop(`the PR for #${number} has moved on from ${env.FIX_HEAD}.`);
  // The decision saw no ready, so one applied since Build failed came after it. Its run may have gone
  // first while this job waited, and ended blocked with nothing pushed and the label removed.
  const readyAt = lastReadyAt(events, ownerUserIds);
  if (!build.updated_at) throw new Error(`Build run ${env.BUILD_RUN_ID} attempt ${env.BUILD_RUN_ATTEMPT} has no finish time.`);
  if (readyAt && readyAt >= build.updated_at) return stop(`the owner applied ${READY_LABEL} to #${number} after Build failed, so that run had its turn.`);
  const approved = await sizeApproved({ issue, ownerUserIds, api });
  return {
    passed: true,
    lines: [`Fixing #${number} at ${env.FIX_HEAD}.`],
    outputs: { run: 'true', issue: String(number), 'size-approved': String(approved) },
  };
}

await runIfMain(import.meta.url, async env => {
  const [mode] = process.argv.slice(2);
  if (mode !== undefined && mode !== 'recheck') throw new Error(`Usage: fix-trigger.mjs [recheck], not "${mode}".`);
  const result = mode === 'recheck' ? await recheck({ env }) : await run({ env });
  const outputs = Object.entries(result.outputs).map(([key, value]) => `${key}=${value}\n`).join('');
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, outputs);
  return result;
});
