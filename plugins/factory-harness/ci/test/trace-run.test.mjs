import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { issueTrace } from '../trace.mjs';
import { ISSUE_RUN_NAME, runIssue, runSpans, traceRun } from '../trace-run.mjs';

const REPO = 'owner/product';
const SHA = 'a'.repeat(40);
const pullFrom = (ref, repo = REPO) => ({ number: 9, merged_at: '2026-12-20T18:02:09Z', merge_commit_sha: SHA, head: { ref, repo: repo && { full_name: repo } } });
const issueOf = (run, pulls = []) => runIssue({ head_sha: SHA, ...run }, REPO, async sha => (sha === SHA ? pulls : assert.fail(`unexpected commit ${sha}`)));
const branchRun = (event, ref, repo = REPO) => ({ event, head_branch: ref, head_repository: repo && { full_name: repo } });
const FIX = { event: 'workflow_run', head_branch: 'main', display_title: `Fix factory/issue-35 at ${SHA}` };

const job = (name, conclusion, from = '10:00:10', to = '10:01:10') =>
  ({ id: name.length, name, status: conclusion ? 'completed' : 'in_progress', conclusion, started_at: `2026-12-20T${from}Z`, completed_at: conclusion && `2026-12-20T${to}Z`, html_url: `https://github.com/${REPO}/job` });
const RUN = { id: 100, run_attempt: 1, status: 'completed', conclusion: 'failure', event: 'pull_request', path: '.github/workflows/pr-checks.yml', run_started_at: '2026-12-20T10:00:00Z', head_branch: 'factory/issue-35', head_repository: { full_name: REPO }, html_url: `https://github.com/${REPO}/run` };
const spansFor = (jobs, run = {}) => runSpans({ repository: REPO, issue: '35', jobs, run: { ...RUN, ...run } });

test('each kind of factory run is traced to its issue', async () => {
  assert.equal(await issueOf({ event: 'issues', name: 'Implement issue 35', display_title: 'Implement issue 35' }), '35');
  assert.equal(await issueOf({ event: 'issue_comment', name: 'Spec issue 35', display_title: 'Spec issue 35' }), '35');
  assert.equal(await issueOf(branchRun('pull_request', 'factory/issue-35')), '35');
  assert.equal(await issueOf(branchRun('pull_request_target', 'factory/issue-35', 'Owner/Product')), '35');
  assert.equal(await issueOf(FIX, [pullFrom('factory/issue-35')]), '35');
  assert.equal(await issueOf({ event: 'push', head_branch: 'main' }, [pullFrom('factory/issue-35')]), '35');
});

test('a run that isn\'t for a factory issue belongs to no trace', async () => {
  const others = [
    [{ event: 'issue_comment', name: 'Spec not needed for issue 35', display_title: 'Spec not needed for issue 35' }],
    // No run name, so this is the title of someone's issue.
    [{ event: 'issues', name: 'Spec', display_title: 'Implement issue 35' }],
    [branchRun('pull_request', 'fix-typo')],
    [branchRun('pull_request', 'factory/issue-35', 'stranger/product')],
    [branchRun('pull_request', 'factory/issue-35', null)],
    [{ ...FIX, display_title: `Fix main at ${SHA}` }],
    [FIX, []],
    [FIX, [pullFrom('factory/issue-35', 'stranger/product')]],
    [FIX, [pullFrom('factory/issue-36')]],
    [{ event: 'push' }, []],
    [{ event: 'push' }, [pullFrom('deps')]],
    [{ event: 'push' }, [{ ...pullFrom('factory/issue-35'), merged_at: null }]],
    [{ event: 'push' }, [{ ...pullFrom('factory/issue-35'), merge_commit_sha: 'b'.repeat(40) }]],
    [{ event: 'workflow_dispatch', display_title: 'Implement issue 35' }],
  ];
  for (const [run, pulls] of others) assert.equal(await issueOf(run, pulls), null, JSON.stringify([run, pulls]));
});

test('a PR can\'t choose its issue by changing its run name', async () => {
  assert.equal(await issueOf({ ...branchRun('pull_request', 'factory/issue-35'), display_title: 'Implement issue 36' }), '35');
  assert.equal(await issueOf({ ...branchRun('pull_request', 'fix-typo'), display_title: 'Implement issue 36' }), null);
});

test('a run becomes a span under the issue, with each job that ran under it and how it ended', () => {
  const [run, ...jobs] = spansFor([job('Size', 'success'), job('Holdouts', 'failure', '10:00:10', '10:05:00'), job('Slower', 'timed_out'), job('Stopped one', 'cancelled'), job('Not needed', 'skipped'), job('Running', null)]);
  const { traceId, rootSpanId } = issueTrace(REPO, '35');
  assert.deepEqual([run.name, run.status.code, run.traceId, run.parentSpanId], ['pr-checks', 2, traceId, rootSpanId]);
  assert.equal(run.endTimeUnixNano - run.startTimeUnixNano, 300e9, 'from the request to the last job\'s end');
  assert.deepEqual(jobs.map(({ name, status }) => [name, status?.code]), [['pr-checks / Size', 1], ['pr-checks / Holdouts', 2], ['pr-checks / Slower', 2], ['pr-checks / Stopped one', undefined]]);
  for (const span of jobs) assert.deepEqual([span.traceId, span.parentSpanId], [traceId, run.spanId]);
  assert.equal(new Set([run, ...jobs].map(span => span.spanId)).size, 5);
  assert.deepEqual(spansFor([job('Size', 'success')]).map(span => span.spanId), [run.spanId, jobs[0].spanId], 'sending a run again repeats its IDs');
});

test('a re-run sends only the jobs it ran again', () => {
  const again = spansFor([job('Size', 'success'), job('Holdouts', 'success', '11:00:10', '11:01:00')], { run_attempt: 2, run_started_at: '2026-12-20T11:00:00Z' });
  assert.deepEqual(again.map(span => span.name), ['pr-checks', 'pr-checks / Holdouts']);
  assert.notEqual(again[0].spanId, spansFor([job('Size', 'success')])[0].spanId);
});

test('a job GitHub says ended before it started gets no negative length, and a run with no jobs no span', () => {
  const span = spansFor([job('Size', 'cancelled', '10:01:00', '10:00:30')])[1];
  assert.equal(span.startTimeUnixNano, span.endTimeUnixNano);
  assert.deepEqual(spansFor([job('Not needed', 'skipped')]), []);
});

const ENV = {
  GITHUB_REPOSITORY: REPO, GITHUB_API_URL: 'https://api.example.net', GITHUB_TOKEN: 'read-token', TRACE_RUN_ID: '100', TRACE_RUN_ATTEMPT: '',
  TRACE_OTEL_ENDPOINT: 'https://otlp.example.net', TRACE_OTEL_HEADERS: 'Authorization=Basic%20abc',
};
const answering = answers => async url => ({ ok: true, json: async () => answers[url.replace(`https://api.example.net/repos/${REPO}/`, '')] ?? assert.fail(`unexpected read of ${url}`) });
const JOBS = { jobs: [job('Size', 'success')] };

test('a run is read by its ID and sent with the decoded header', async () => {
  const sent = [];
  const send = async request => { sent.push(request); return 'sent'; };
  assert.deepEqual(await traceRun(ENV, { send, fetchImpl: answering({ 'actions/runs/100': { ...RUN, run_attempt: 2 }, 'actions/runs/100/attempts/2/jobs?per_page=100': JOBS }) }), ['Issue 35: pr-checks, pr-checks / Size.', 'sent']);
  assert.deepEqual(sent[0].headers, { Authorization: 'Basic abc' });
  await traceRun({ ...ENV, TRACE_RUN_ATTEMPT: '1' }, { send, fetchImpl: answering({ 'actions/runs/100/attempts/1': RUN, 'actions/runs/100/attempts/1/jobs?per_page=100': JOBS }) });
  assert.equal(sent.length, 2);
});

test('nothing is read when traces are off or the ID is no number, and nothing sent for other runs', async () => {
  const refuse = { fetchImpl: () => assert.fail('read'), send: () => assert.fail('sent') };
  assert.match((await traceRun({ ...ENV, TRACE_OTEL_ENDPOINT: '' }, refuse))[0], /off/);
  for (const change of [{ TRACE_RUN_ID: '' }, { TRACE_RUN_ID: '1/../2' }, { TRACE_RUN_ATTEMPT: 'x' }]) await assert.rejects(traceRun({ ...ENV, ...change }, refuse), /must be a number/);
  assert.match((await traceRun(ENV, { ...refuse, fetchImpl: answering({ 'actions/runs/100': { ...RUN, head_branch: 'main' } }) }))[0], /isn't for a factory issue/);
  await assert.rejects(traceRun(ENV, { ...refuse, fetchImpl: answering({ 'actions/runs/100': { ...RUN, status: 'in_progress' } }) }), /hasn't finished/);
});

test('a problem is a warning that holds no header, and the job still passes', async () => {
  const script = fileURLToPath(new URL('../trace-run.mjs', import.meta.url));
  const { status, stdout } = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...ENV, TRACE_RUN_ID: 'x' } });
  assert.equal(status, 0);
  assert.match(stdout, /^::warning::The run wasn't added/);
  const badHeader = traceRun({ ...ENV, TRACE_OTEL_HEADERS: 'secret-with-no-name' }, { fetchImpl: answering({ 'actions/runs/100': RUN, 'actions/runs/100/attempts/1/jobs?per_page=100': JOBS }) });
  await assert.rejects(badHeader, error => /TRACE_OTEL_HEADERS/.test(error.message) && !/secret/.test(error.message));
});

test('the documented workflows set the run names the trace reads', () => {
  const docs = fs.readFileSync(fileURLToPath(new URL('../../../../docs/hooks.md', import.meta.url)), 'utf8');
  const names = [...docs.matchAll(/^run-name: (.*issue.*github\.event\.issue\.number.*)$/gm)].map(([, name]) => name);
  assert.equal(names.length, 2);
  // Spec's name has two forms; the first is for an event that can start a round.
  for (const name of names) {
    const shown = name.replace(/\$\{\{ .*&& '([^']*)' \|\| '[^']*' \}\}/, '$1').replace('${{ github.event.issue.number }}', '35');
    assert.match(shown, ISSUE_RUN_NAME);
  }
});
