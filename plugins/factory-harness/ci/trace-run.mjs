// Adds a finished workflow run to its issue's trace: the run, and under it each job that ran. GitHub says
// when each one ran and how it ended, so a job that was cancelled or timed out is there too.
//
// Runs in a workflow of its own that starts when another finishes, so nothing here can fail or delay the
// factory, and its telemetry token never meets an agent. Every problem is a warning, because a trace is
// only for looking at. It needs only the run's ID, so any run can be sent again by hand.
//
// Environment: GITHUB_TOKEN (actions read and pull-requests read), TRACE_RUN_ID, TRACE_RUN_ATTEMPT (empty
// for the latest), TRACE_OTEL_ENDPOINT, TRACE_OTEL_HEADERS and what GitHub sets.

import path from 'node:path';
import { FIX_RUN_NAME } from './fix-trigger.mjs';
import { getJson, runIfMain } from './lib/pull-request.mjs';
import { decodeHeaders, headersObject } from './run-agent.mjs';
import { id, issueTrace, sendSpans, span, spanBody } from './trace.mjs';

const BRANCH = /^factory\/issue-([1-9]\d*)$/;

/**
 * The run name the spec and implement workflows must use for a run that does something: GitHub's API
 * doesn't say which issue started a run.
 */
export const ISSUE_RUN_NAME = /^(?:Spec|Implement) issue ([1-9]\d*)$/;

const same = (a, b) => a?.toLowerCase() === b?.toLowerCase();

/**
 * The issue a run belongs to, or null. `pullsOf` lists the PRs of a commit. A fork's PR doesn't count,
 * whatever its branch is called. A run's title is read only for events that always use the default branch's workflow
 * file, because a PR can change the run name in its own.
 */
export async function runIssue(run, repository, pullsOf) {
  const own = (ref, headRepository) => (same(headRepository, repository) ? BRANCH.exec(ref ?? '')?.[1] ?? null : null);
  const ofPull = pull => (pull ? own(pull.head.ref, pull.head.repo?.full_name) : null);
  switch (run.event) {
    case 'issues':
    case 'issue_comment':
      // With no run name the title is the issue's own, which anyone can choose, and `name` is the workflow's.
      return run.name === run.display_title ? ISSUE_RUN_NAME.exec(run.display_title)?.[1] ?? null : null;
    case 'pull_request':
    case 'pull_request_target':
      return own(run.head_branch, run.head_repository?.full_name);
    case 'workflow_run': {
      // The title has the branch but not whose it is, so one of the commit's PRs has to confirm it. A fork
      // with the same branch name at one of that PR's commits still gets through, with a fix run that did nothing.
      const [, issue, sha] = FIX_RUN_NAME.exec(run.display_title) ?? [];
      return issue && (await pullsOf(sha)).some(pull => ofPull(pull) === issue) ? issue : null;
    }
    case 'push':
      return ofPull((await pullsOf(run.head_sha)).find(pull => pull.merged_at && pull.merge_commit_sha === run.head_sha));
    default:
      return null;
  }
}

const PASSED = { success: true, failure: false, timed_out: false };

/** The spans for a run and its jobs, or none if no job ran. */
export function runSpans({ repository, issue, run, jobs }) {
  const started = Date.parse(run.run_started_at);
  // Re-running some jobs lists the others again, with new IDs but their old times.
  const ran = jobs.filter(job => job.status === 'completed' && job.conclusion !== 'skipped' && Date.parse(job.started_at) >= started && job.completed_at)
    // GitHub can give a job cancelled in the queue an end before its start.
    .map(job => ({ ...job, from: Date.parse(job.started_at), to: Math.max(Date.parse(job.started_at), Date.parse(job.completed_at)) }));
  if (ran.length === 0) return [];
  const { traceId, rootSpanId } = issueTrace(repository, issue);
  const key = [repository.toLowerCase(), String(run.id), String(run.run_attempt)];
  const runSpanId = id(8, 'run', ...key);
  // The file's name, because GitHub gives the run name in place of the workflow's.
  const workflow = path.posix.basename(run.path.split('@')[0]).replace(/\.ya?ml$/, '');
  const step = (spanId, parentSpanId, name, from, to, { conclusion, html_url: url }) => span({
    traceId, spanId, parentSpanId, name, from, to, passed: PASSED[conclusion] ?? null,
    attributes: { 'factory.issue': issue, 'github.repository': repository, 'github.workflow': workflow, 'github.run_id': run.id, 'github.run_attempt': run.run_attempt, 'github.conclusion': conclusion, 'url.full': url },
  });
  return [
    // From when it was asked for, so time spent queued shows as a gap before the first job.
    step(runSpanId, rootSpanId, workflow, started, Math.max(...ran.map(job => job.to)), run),
    ...ran.map(job => step(id(8, 'job', ...key, String(job.id)), runSpanId, `${workflow} / ${job.name}`, job.from, job.to, job)),
  ];
}

const timedFetch = (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(10_000) });

/** Works out and sends the run's spans. Returns lines for the log. Throws if GitHub can't be read; the caller turns that into a warning. */
export async function traceRun(env, { fetchImpl = timedFetch, send = sendSpans } = {}) {
  if (!env.TRACE_OTEL_ENDPOINT) return ['Traces are off: no endpoint was given.'];
  for (const [name, value] of [['run ID', env.TRACE_RUN_ID], ['run attempt', env.TRACE_RUN_ATTEMPT || '1']]) {
    if (!/^[1-9]\d*$/.test(value ?? '')) throw new Error(`the ${name} must be a number.`);
  }
  const repository = env.GITHUB_REPOSITORY;
  const read = resource => getJson(`${env.GITHUB_API_URL}/repos/${repository}/${resource}`, env.GITHUB_TOKEN, fetchImpl);
  const run = await read(`actions/runs/${env.TRACE_RUN_ID}${env.TRACE_RUN_ATTEMPT ? `/attempts/${env.TRACE_RUN_ATTEMPT}` : ''}`);
  if (run.status !== 'completed') throw new Error(`run ${run.id} hasn't finished.`);
  const issue = await runIssue(run, repository, sha => read(`commits/${sha}/pulls`));
  if (!issue) return ['No trace: this run isn\'t for a factory issue.'];
  // One page: no factory workflow comes near 100 jobs.
  const { jobs } = await read(`actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  const spans = runSpans({ repository, issue, run, jobs });
  if (spans.length === 0) return ['Nothing to send: no job of this run did anything.'];
  const headers = headersObject(decodeHeaders(env.TRACE_OTEL_HEADERS ?? '', 'TRACE_OTEL_HEADERS'));
  return [`Issue ${issue}: ${spans.map(({ name }) => name).join(', ')}.`, await send({ endpoint: env.TRACE_OTEL_ENDPOINT, headers, body: spanBody(spans) })];
}

await runIfMain(import.meta.url, async env => {
  try {
    return { passed: true, lines: await traceRun(env) };
  } catch (error) {
    return { passed: true, lines: [`::warning::The run wasn't added to its issue's trace: ${error.message}`] };
  }
});
