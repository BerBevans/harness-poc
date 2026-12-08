import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FIX_RUNS, decideEvent, decideFix, lastReadyAt, latestMarker, pastAttempts, run } from '../fix-trigger.mjs';
import { withMarker } from '../lib/run-marker.mjs';

const OWNER = { id: 1, login: 'owner', type: 'User' };
const APP = 'acme-factory-implementer';
const APP_USER = { id: 900, login: `${APP}[bot]`, type: 'Bot' };
const HEAD = 'c'.repeat(40);
const OLD = 'd'.repeat(40);
const REPO = 'acme/product';
const READY_AT = '2026-12-08T10:00:00Z';

const workflowRun = overrides => ({
  conclusion: 'failure', event: 'pull_request', head_branch: 'factory/issue-4', head_sha: HEAD,
  head_repository: { full_name: REPO }, ...overrides,
});

test('the event must be a failed Build on a factory branch PR in this repo', () => {
  const decide = (overrides, loopSetting) => decideEvent({ event: { workflow_run: workflowRun(overrides) }, repository: REPO, loopSetting });
  assert.deepEqual(decide({}), { run: true, issue: 4, head: HEAD });
  for (const [overrides, reason] of [
    [{ conclusion: 'success' }, /ended success, not failure/],
    [{ conclusion: 'cancelled' }, /ended cancelled/],
    [{ event: 'push' }, /ran on push, not a pull request/],
    [{ head_branch: 'feature/x' }, /isn't a factory branch/],
    [{ head_branch: 'factory/issue-4-extra' }, /isn't a factory branch/],
    [{ head_repository: { full_name: 'fork/product' } }, /from fork\/product, not this repo/],
  ]) assert.match(decide(overrides).reason, reason);
  for (const setting of ['off', ' OFF ']) assert.match(decide({}, setting).reason, /switched off/);
  assert.equal(decide({}, 'on').run, true);
  assert.throws(() => decide({ head_sha: 'main' }), /isn't a commit SHA/);
});

test('only the owner\'s latest ready counts as the reset', () => {
  const events = [
    { event: 'labeled', label: { name: 'ready' }, actor: OWNER, created_at: '2026-12-08T09:00:00Z' },
    { event: 'labeled', label: { name: 'ready' }, actor: OWNER, created_at: READY_AT },
    { event: 'labeled', label: { name: 'ready' }, actor: { id: 2 }, created_at: '2026-12-08T11:00:00Z' },
    { event: 'labeled', label: { name: 'needs-spec' }, actor: OWNER, created_at: '2026-12-08T12:00:00Z' },
  ];
  assert.equal(lastReadyAt(events, [1]), READY_AT);
  assert.equal(lastReadyAt(events.slice(2), [1]), null);
});

test('only the implementer App\'s comments carry a marker that counts', () => {
  const marked = (user, head) => ({ user, body: withMarker('Done.', { kind: 'implement', outcome: 'done', head }) });
  const comments = [
    marked(APP_USER, OLD),
    marked({ ...APP_USER, type: 'User' }, HEAD),
    marked({ id: 901, login: 'acme-factory-spec[bot]', type: 'Bot' }, HEAD),
    marked(OWNER, HEAD),
    { user: APP_USER, body: 'A comment with no marker.' },
  ];
  assert.deepEqual(latestMarker(comments, APP), { kind: 'implement', outcome: 'done', head: OLD });
  assert.equal(latestMarker([], APP), null);
});

const fixRun = (id, head, overrides = {}) => ({
  id, display_title: `Fix factory/issue-4 at ${head}`, run_attempt: 1, created_at: '2026-12-08T10:30:00Z', ...overrides,
});

test('attempts count every run named for the issue since ready, re-runs included, but not this one', () => {
  const runs = [
    fixRun(11, OLD, { run_attempt: 2 }),
    fixRun(12, HEAD, { created_at: '2026-12-08T09:30:00Z' }),
    fixRun(13, OLD, { display_title: `Fix factory/issue-5 at ${OLD}` }),
    fixRun(14, OLD, { display_title: 'Something else' }),
    fixRun(99, HEAD),
  ];
  assert.deepEqual(pastAttempts({ runs, issue: 4, since: READY_AT, currentRunId: 99, currentAttempt: 1 }), { attempts: 2, heads: new Set([OLD]) });
  const rerun = pastAttempts({ runs, issue: 4, since: READY_AT, currentRunId: 99, currentAttempt: 3 });
  assert.equal(rerun.attempts, 4);
  assert.ok(rerun.heads.has(HEAD), 'a re-run of this run has already tried its head');
});

const facts = overrides => ({
  issue: { number: 4, state: 'open', user: OWNER, labels: [] },
  number: 4,
  head: HEAD,
  ownerUserIds: [1],
  pulls: [{ number: 30, head: { sha: HEAD } }],
  comments: [{ user: APP_USER, body: withMarker('Done.', { kind: 'implement', outcome: 'done', head: HEAD }) }],
  events: [{ event: 'labeled', label: { name: 'ready' }, actor: OWNER, created_at: READY_AT }],
  runs: [],
  appSlug: APP,
  currentRunId: 99,
  currentAttempt: 1,
  ...overrides,
});

test('a failed Build on the implementer\'s done head starts a fix run', () => {
  assert.deepEqual(decideFix(facts()), { run: true, reason: `Build failed on PR #30 at ${HEAD}: fix attempt 1 of ${MAX_FIX_RUNS}.`, pr: 30 });
  const afterFix = facts({
    comments: [{ user: APP_USER, body: withMarker('Fixed.', { kind: 'fix', outcome: 'done', head: HEAD }) }],
    runs: [fixRun(11, OLD)],
  });
  assert.match(decideFix(afterFix).reason, /fix attempt 2 of 2/);
});

test('each guard stops the run', () => {
  const marker = (outcome, head) => [{ user: APP_USER, body: withMarker('x', { kind: 'implement', outcome, head }) }];
  for (const [overrides, reason] of [
    [{ issue: { state: 'open', user: { id: 2, login: 'someone' }, labels: [] } }, /opened by someone, not the owner/],
    [{ issue: { state: 'closed', user: OWNER, labels: [] } }, /#4 is closed/],
    [{ issue: { state: 'open', user: OWNER, labels: [{ name: 'Ready' }] } }, /has ready/],
    [{ pulls: [] }, /has 0 open PRs/],
    [{ pulls: [{ number: 30, head: { sha: OLD } }] }, /has moved on/],
    [{ comments: [] }, /no run marker/],
    [{ comments: marker('done', OLD) }, /didn't push/],
    [{ comments: marker(null, null) }, /didn't push/],
    [{ comments: marker('blocked', HEAD) }, /ended blocked/],
    [{ comments: marker('too-big', HEAD) }, /ended too-big/],
    [{ events: [] }, /No owner has applied ready/],
    [{ runs: [fixRun(11, HEAD)] }, /already had a fix run/],
    [{ currentAttempt: 2, runs: [fixRun(99, HEAD)] }, /already had a fix run/],
    [{ runs: [fixRun(11, OLD), fixRun(12, 'e'.repeat(40))] }, /2 fix attempts since ready was last applied/],
    [{ runs: [fixRun(11, OLD, { run_attempt: 2 })] }, /2 fix attempts/],
  ]) {
    const decision = decideFix(facts(overrides));
    assert.equal(decision.run, false, String(reason));
    assert.match(decision.reason, reason);
  }
});

test('runs before the owner last applied ready don\'t count, so ready resets the cap', () => {
  const before = { created_at: '2026-12-08T09:59:59Z' };
  assert.equal(decideFix(facts({ runs: [fixRun(11, OLD, before), fixRun(12, HEAD, before)] })).run, true);
});

test('the script reads the API and writes its outputs', async () => {
  const API = 'https://api.example.test';
  const base = `${API}/repos/${REPO}`;
  const requests = [];
  const answers = {
    [`${base}/issues/4`]: { number: 4, state: 'open', user: OWNER, labels: [] },
    [`${base}/pulls?state=open&head=acme%3Afactory%2Fissue-4`]: [{ number: 30, head: { sha: HEAD } }],
    [`${base}/issues/4/comments?per_page=100&page=1`]: facts().comments,
    [`${base}/issues/4/events?per_page=100&page=1`]: facts().events.map(e => ({ ...e, id: 1 })),
    [`${base}/actions/runs/99`]: { workflow_id: 7 },
    [`${base}/actions/workflows/7/runs?event=workflow_run&created=%3E%3D2026-12-08T10%3A00%3A00Z&per_page=100&page=1`]: { workflow_runs: [fixRun(99, HEAD)] },
  };
  const fetchImpl = async url => {
    requests.push(url);
    if (!(url in answers)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => answers[url] };
  };
  const env = {
    GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: 'event.json', GITHUB_API_URL: API, GITHUB_REPOSITORY: REPO,
    GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 't', OWNER_USER_IDS: '1', IMPLEMENTER_APP_SLUG: APP,
  };
  const result = await run({ env, fetchImpl, readEvent: () => ({ workflow_run: workflowRun() }) });
  assert.deepEqual(result.outputs, { run: 'true', issue: '4', pr: '30', head: HEAD });
  assert.equal(requests.length, Object.keys(answers).length);

  const skipped = await run({ env, fetchImpl, readEvent: () => ({ workflow_run: workflowRun({ conclusion: 'success' }) }) });
  assert.deepEqual(skipped.outputs, { run: 'false' });

  await assert.rejects(run({ env: { ...env, GITHUB_EVENT_NAME: 'pull_request' }, fetchImpl }), /must run on workflow_run/);
  await assert.rejects(run({ env: { ...env, IMPLEMENTER_APP_SLUG: `${APP}[bot]` }, fetchImpl }), /IMPLEMENTER_APP_SLUG must be/);
  await assert.rejects(run({ env: { ...env, GITHUB_RUN_ATTEMPT: '' }, fetchImpl }), /GITHUB_RUN_ATTEMPT must be set/);
});
