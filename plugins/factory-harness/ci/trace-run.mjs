// Adds a workflow run's jobs to its issue's trace, from the last job of the workflow. GitHub says when
// each job ran and how it ended, so a job that was cancelled or timed out is there too.
//
// Runs in a job of its own, which starts no agent and checks nothing out, so its telemetry token never
// meets one. It never fails: every problem is a warning, because a trace is only for looking at.
//
// Environment: GITHUB_TOKEN (actions read, and pull-requests read for pushes to the default branch),
// TRACE_OTEL_ENDPOINT, TRACE_OTEL_HEADERS and what GitHub sets.

import fs from 'node:fs';
import { getJson, runIfMain } from './lib/pull-request.mjs';
import { decodeHeaders, headersObject } from './run-agent.mjs';
import { id, issueTrace, sendSpans, span, spanBody } from './trace.mjs';

const BRANCH = /^factory\/issue-([1-9]\d*)$/;
// The labels that start a factory step. Others say nothing about the issue's progress.
const STEP_LABELS = ['needs-spec', 'ready'];

const branchIssue = (ref, headRepository, repository) =>
  headRepository?.toLowerCase() === repository.toLowerCase() ? BRANCH.exec(ref ?? '')?.[1] ?? null : null;

/**
 * The issue a run belongs to, as { issue, pull }, or null. `pullsOf` lists the PRs of a commit; a push
 * needs it, because only its merged PR says which issue it was. A fork's branch name doesn't count.
 */
export async function runIssue(event, repository, pullsOf) {
  if (event.issue) return event.issue.pull_request ? null : { issue: String(event.issue.number) };
  const found = (issue, pull) => (issue ? { issue, ...(pull ? { pull } : {}) } : null);
  if (event.pull_request) {
    const { head, number } = event.pull_request;
    return found(branchIssue(head.ref, head.repo?.full_name, repository), { number });
  }
  if (event.workflow_run) return found(branchIssue(event.workflow_run.head_branch, event.workflow_run.head_repository?.full_name, repository));
  if (!event.after) return null;
  const pull = (await pullsOf(event.after)).find(candidate => candidate.merged_at && candidate.merge_commit_sha === event.after);
  return pull ? found(branchIssue(pull.head.ref, pull.head.repo?.full_name, repository), { number: pull.number, mergedAt: pull.merged_at }) : null;
}

/** The spans for a run: its finished jobs, and the label or merge that started it. Skipped jobs are left out. */
export function runSpans({ event, repository, issue, pull, jobs, run }) {
  const { traceId, rootSpanId } = issueTrace(repository, issue);
  const add = (spanId, name, rest) => span({ traceId, spanId, parentSpanId: rootSpanId, name, ...rest });
  const about = { 'factory.issue': issue, 'github.repository': repository, 'github.pull_request': pull?.number };
  const spans = jobs.filter(job => job.status === 'completed' && job.conclusion !== 'skipped' && job.started_at && job.completed_at).map(job => {
    const from = Date.parse(job.started_at);
    return add(id(8, 'job', repository.toLowerCase(), run.id, run.attempt, String(job.id)), `${run.workflow} / ${job.name}`, {
      // GitHub can give a job cancelled in the queue an end before its start.
      from, to: Math.max(from, Date.parse(job.completed_at)),
      passed: { success: true, failure: false, timed_out: false }[job.conclusion] ?? null,
      attributes: { ...about, 'github.workflow': run.workflow, 'github.run_id': run.id, 'github.run_attempt': run.attempt, 'github.conclusion': job.conclusion, 'url.full': job.html_url },
    });
  });
  if (event.action === 'labeled' && event.issue && STEP_LABELS.includes(event.label?.name)) {
    spans.push(add(id(8, 'label', repository.toLowerCase(), issue, event.label.name, event.issue.updated_at), `label ${event.label.name}`, { from: Date.parse(event.issue.updated_at), attributes: about }));
  }
  if (pull?.mergedAt) spans.push(add(id(8, 'merge', repository.toLowerCase(), String(pull.number)), `merge PR ${pull.number}`, { from: Date.parse(pull.mergedAt), attributes: about }));
  return spans;
}

/** Works out and sends the run's spans. Returns lines for the log. Throws if GitHub can't be read; the caller turns that into a warning. */
export async function traceRun(env, { fetchImpl = fetch, delays, send = sendSpans } = {}) {
  if (!env.TRACE_OTEL_ENDPOINT) return ['Traces are off: no endpoint was given.'];
  const repository = env.GITHUB_REPOSITORY;
  const api = `${env.GITHUB_API_URL}/repos/${repository}`;
  const read = path => getJson(`${api}/${path}`, env.GITHUB_TOKEN, fetchImpl, { ...(delays ? { delays } : {}) });
  const event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const found = await runIssue(event, repository, sha => read(`commits/${sha}/pulls`));
  if (!found) return ['No trace: this run isn\'t for a factory issue.'];
  const run = { id: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT || '1', workflow: env.GITHUB_WORKFLOW };
  // One page: no factory workflow comes near 100 jobs.
  const { jobs } = await read(`actions/runs/${run.id}/attempts/${run.attempt}/jobs?per_page=100`);
  const spans = runSpans({ event, repository, ...found, jobs, run });
  if (spans.length === 0) return ['Nothing to send: no job of this run did anything.'];
  const headers = headersObject(env.TRACE_OTEL_HEADERS ? decodeHeaders(env.TRACE_OTEL_HEADERS) : '');
  return [`${spans.map(({ name }) => name).join(', ')}.`, await send({ endpoint: env.TRACE_OTEL_ENDPOINT, headers, body: spanBody(spans) })];
}

await runIfMain(import.meta.url, async env => {
  try {
    return { passed: true, lines: await traceRun(env) };
  } catch (error) {
    return { passed: true, lines: [`::warning::The run wasn't added to its issue's trace: ${error.message}`] };
  }
});
