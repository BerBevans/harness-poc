import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { issueTrace } from '../trace.mjs';
import { runIssue, runSpans, traceRun } from '../trace-run.mjs';

const REPO = 'owner/product';
const SHA = 'a'.repeat(40);
const head = (ref, repo = REPO) => ({ ref, repo: { full_name: repo } });
const merged = { number: 9, merged_at: '2026-12-20T18:02:09Z', merge_commit_sha: SHA, head: head('factory/issue-35') };
const issueOf = (event, pulls = []) => runIssue(event, REPO, async () => pulls);
const job = (name, conclusion, from = '10:00:00', to = '10:01:00') =>
  ({ id: name.length, name, status: conclusion ? 'completed' : 'in_progress', conclusion, started_at: `2026-12-20T${from}Z`, completed_at: conclusion && `2026-12-20T${to}Z`, html_url: `https://github.com/${REPO}/job` });
const RUN = { id: '100', attempt: '1', workflow: 'Build' };
const spansFor = (jobs, more = {}) => runSpans({ event: {}, repository: REPO, issue: '35', jobs, run: RUN, ...more });

test('each kind of factory run is traced to its issue', async () => {
  assert.deepEqual(await issueOf({ issue: { number: 35 } }), { issue: '35' });
  assert.deepEqual(await issueOf({ pull_request: { number: 9, head: head('factory/issue-35') } }), { issue: '35', pull: { number: 9 } });
  assert.deepEqual(await issueOf({ workflow_run: { head_branch: 'factory/issue-35', head_repository: { full_name: REPO } } }), { issue: '35' });
  assert.deepEqual(await issueOf({ after: SHA }, [merged]), { issue: '35', pull: { number: 9, mergedAt: merged.merged_at } });
});

test('a run that isn\'t for a factory issue belongs to no trace', async () => {
  const others = [
    { issue: { number: 9, pull_request: {} } },
    { pull_request: { number: 9, head: head('fix-typo') } },
    { pull_request: { number: 9, head: head('factory/issue-35', 'stranger/product') } },
    { pull_request: { number: 9, head: { ref: 'factory/issue-35', repo: null } } },
    { workflow_run: { head_branch: 'main', head_repository: { full_name: REPO } } },
    { workflow_run: { head_branch: 'factory/issue-35', head_repository: { full_name: 'stranger/product' } } },
    {},
  ];
  for (const event of others) assert.equal(await issueOf(event), null, JSON.stringify(event));
  for (const pull of [{ ...merged, merged_at: null }, { ...merged, merge_commit_sha: 'b'.repeat(40) }, { ...merged, head: head('deps') }]) {
    assert.equal(await issueOf({ after: SHA }, [pull]), null, JSON.stringify(pull));
  }
});

test('every job that ran becomes a span under the issue, with how it ended', () => {
  const spans = spansFor([job('Build', 'success'), job('Mutation', 'failure'), job('Slow', 'timed_out'), job('Stopped one', 'cancelled'), job('Not needed', 'skipped'), job('Trace itself', null)]);
  assert.deepEqual(spans.map(({ name, status }) => [name, status?.code]), [['Build / Build', 1], ['Build / Mutation', 2], ['Build / Slow', 2], ['Build / Stopped one', undefined]]);
  const { traceId, rootSpanId } = issueTrace(REPO, '35');
  for (const span of spans) assert.deepEqual([span.traceId, span.parentSpanId], [traceId, rootSpanId]);
  assert.equal(new Set(spans.map(span => span.spanId)).size, spans.length);
  assert.equal(spans[0].endTimeUnixNano - spans[0].startTimeUnixNano, 60e9);
  assert.deepEqual(spansFor([job('Build', 'success')])[0].spanId, spans[0].spanId, 'sending a run again repeats its IDs');
});

test('a job GitHub says ended before it started gets no negative length', () => {
  const [span] = spansFor([job('Build', 'cancelled', '10:01:00', '10:00:00')]);
  assert.equal(span.startTimeUnixNano, span.endTimeUnixNano);
});

test('the label or merge that started a run is a step of its own', () => {
  const label = name => spansFor([], { event: { action: 'labeled', label: { name }, issue: { number: 35, updated_at: '2026-12-20T17:00:00Z' } } }).map(span => span.name);
  assert.deepEqual([label('ready'), label('needs-spec'), label('bug')], [['label ready'], ['label needs-spec'], []]);
  const [merge] = spansFor([], { pull: { number: 9, mergedAt: merged.merged_at } });
  assert.deepEqual([merge.name, merge.startTimeUnixNano], ['merge PR 9', `${Date.parse(merged.merged_at)}000000`]);
});

function environment(t, event) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'event.json'), JSON.stringify(event));
  return {
    GITHUB_EVENT_PATH: path.join(dir, 'event.json'), GITHUB_REPOSITORY: REPO, GITHUB_API_URL: 'https://api.example.net', GITHUB_TOKEN: 'read-token',
    GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '2', GITHUB_WORKFLOW: 'Build', TRACE_OTEL_ENDPOINT: 'https://otlp.example.net', TRACE_OTEL_HEADERS: 'Authorization=Basic%20abc',
  };
}
const answering = answers => async url => ({ ok: true, json: async () => answers[url.replace(`https://api.example.net/repos/${REPO}/`, '')] ?? assert.fail(`unexpected read of ${url}`) });

test('a merged factory PR\'s deploy sends its merge and its jobs, with the decoded header', async t => {
  const sent = [];
  const lines = await traceRun(environment(t, { after: SHA }), {
    fetchImpl: answering({ [`commits/${SHA}/pulls`]: [merged], 'actions/runs/100/attempts/2/jobs?per_page=100': { jobs: [job('Deploy', 'success')] } }),
    send: async request => { sent.push(request); return 'sent'; },
  });
  assert.deepEqual(sent[0].headers, { Authorization: 'Basic abc' });
  assert.deepEqual(sent[0].body.resourceSpans[0].scopeSpans[0].spans.map(span => span.name), ['Build / Deploy', 'merge PR 9']);
  assert.deepEqual(lines, ['Build / Deploy, merge PR 9.', 'sent']);
});

test('nothing is read or sent when traces are off, and nothing sent for other runs', async t => {
  const refuse = { fetchImpl: () => assert.fail('read'), send: () => assert.fail('sent') };
  assert.match((await traceRun({ ...environment(t, { issue: { number: 35 } }), TRACE_OTEL_ENDPOINT: '' }, refuse))[0], /off/);
  assert.match((await traceRun(environment(t, { pull_request: { number: 9, head: head('fix-typo') } }), refuse))[0], /isn't for a factory issue/);
  const skipped = answering({ 'actions/runs/100/attempts/2/jobs?per_page=100': { jobs: [job('Fix', 'skipped')] } });
  assert.match((await traceRun(environment(t, { issue: { number: 35 } }), { ...refuse, fetchImpl: skipped }))[0], /Nothing to send/);
});

test('a problem is a warning and the job still passes, without the header in the log', t => {
  const script = fileURLToPath(new URL('../trace-run.mjs', import.meta.url));
  const run = change => spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...environment(t, 'not an event'), ...change } });
  for (const { status, stdout } of [run({ GITHUB_EVENT_PATH: '/nowhere/event.json' }), run({ GITHUB_REPOSITORY: '' })]) {
    assert.equal(status, 0);
    assert.doesNotMatch(stdout, /abc/);
  }
  assert.match(run({ GITHUB_EVENT_PATH: '/nowhere/event.json' }).stdout, /^::warning::The run wasn't added/);
});
