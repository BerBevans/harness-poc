import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FIX_JOB_NAMES, MAX_FIX_RUNS, decideEvent, decideFix, failedJobsProblem, noticeFor, noticePosted, parseFixJobs, issueRuns, lastReadyAt, latestMarker, pastAttempts, recheck, run } from '../fix-trigger.mjs';
import { noticeMarker, withMarker } from '../lib/run-marker.mjs';

const OWNER = { id: 1, login: 'owner', type: 'User' };
const APP = 'acme-factory-implementer';
const APP_USER = { id: 900, login: `${APP}[bot]`, type: 'Bot' };
const HEAD = 'c'.repeat(40);
const OLD = 'd'.repeat(40);
const REPO = 'acme/product';
const READY_AT = '2026-12-08T10:00:00Z';

const workflowRun = overrides => ({
  id: 5, run_attempt: 2, conclusion: 'failure', event: 'pull_request', head_branch: 'factory/issue-4', head_sha: HEAD,
  head_repository: { full_name: REPO }, ...overrides,
});

test('the event must be a failed Build on a factory branch PR in this repo', () => {
  const decide = (overrides, loopSetting) => decideEvent({ event: { workflow_run: workflowRun(overrides) }, repository: REPO, loopSetting });
  assert.deepEqual(decide({}), { run: true, issue: 4, head: HEAD, runId: 5, attempt: 2 });
  assert.throws(() => decide({ run_attempt: 0 }), /no id or attempt number/);
  for (const [overrides, reason] of [
    [{ conclusion: 'success' }, /ended success, not failure/],
    [{ conclusion: 'cancelled' }, /ended cancelled/],
    [{ event: 'push' }, /ran on push, not a pull request/],
    [{ head_branch: 'feature/x' }, /isn't a factory branch/],
    [{ head_branch: 'factory/issue-4-extra' }, /isn't a factory branch/],
    [{ head_repository: { full_name: 'fork/product' } }, /from fork\/product, not this repo/],
  ]) assert.match(decide(overrides).reason, reason);
  for (const setting of ['off', ' OFF ']) assert.match(decide({}, setting).reason, /switched off/);
  for (const setting of ['on', '', undefined]) assert.equal(decide({}, setting).run, true);
  for (const typo of ['of', 'false', '0', 'disabled']) assert.throws(() => decide({}, typo), /FACTORY_FIX_LOOP must be on, off or unset/);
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
// A job as the jobs API lists it: a runner started it when it has steps.
const job = (attempt, conclusion = 'failure', overrides = {}) =>
  ({ name: FIX_JOB_NAMES[0], run_attempt: attempt, conclusion, steps: [{ name: 'Set up job' }], started_at: `2026-12-08T1${attempt}:00:00Z`, ...overrides });
const jobs = entries => new Map(entries);

test('an attempt counts under either name of the fix job, and the other jobs of a run don\'t', () => {
  for (const [name, attempts] of [['Fix / agent', 1], ['Fix', 1], ['Fix / prepare', 0], ['Fix / post', 0]]) {
    const counted = pastAttempts({ runs: [fixRun(11, OLD)], jobsByRun: jobs([[11, [job(1, 'failure', { name })]]]), currentRunId: 99, currentAttempt: 1 });
    assert.equal(counted.attempts, attempts, name);
  }
});

test('only the issue\'s runs since ready count, each once', () => {
  const runs = [
    fixRun(11, OLD), fixRun(11, OLD),
    fixRun(12, HEAD, { created_at: '2026-12-08T09:30:00Z' }),
    fixRun(13, OLD, { display_title: `Fix factory/issue-5 at ${OLD}` }),
    fixRun(14, OLD, { display_title: 'Something else' }),
  ];
  assert.deepEqual(issueRuns(runs, 4, READY_AT).map(r => r.id), [11]);
});

test('an attempt is a fix job a runner started, any conclusion, re-runs included', () => {
  const runs = [fixRun(11, OLD), fixRun(12, HEAD), fixRun(13, HEAD), fixRun(14, HEAD), fixRun(99, HEAD)];
  const counted = pastAttempts({
    runs,
    jobsByRun: jobs([
      [11, [job(1, 'success'), job(2, 'cancelled'), job(1, 'success', { name: 'Decide' })]],
      [12, [job(1, 'skipped')]],
      [13, [job(1, 'cancelled', { steps: [] })]],
      [14, [job(1, 'skipped', { name: 'Decide' })]],
      [99, [job(1, null)]],
    ]),
    currentRunId: 99,
    currentAttempt: 1,
  });
  assert.deepEqual(counted, { attempts: 2, heads: new Set([OLD]) }, 'skipped, never started and this attempt don\'t count');
  const rerun = pastAttempts({ runs: [fixRun(99, HEAD)], jobsByRun: jobs([[99, [job(1), job(2, null)]]]), currentRunId: 99, currentAttempt: 2 });
  assert.deepEqual(rerun, { attempts: 1, heads: new Set([HEAD]) }, 'a re-run of this run has already tried its head');
  // As the API lists them when only the keep-transcript job is run again (tried 2026-12-24).
  const copied = pastAttempts({ runs: [fixRun(11, OLD)], jobsByRun: jobs([[11, [job(1), job(2, 'failure', { started_at: job(1).started_at })]]]), currentRunId: 99, currentAttempt: 1 });
  assert.equal(copied.attempts, 1, 're-running another job of the run is not another fix');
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
  jobsByRun: new Map(),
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
    jobsByRun: jobs([[11, [job(1)]]]),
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
    [{ runs: [fixRun(11, HEAD)], jobsByRun: jobs([[11, [job(1)]]]) }, /already had a fix run/],
    [{ currentAttempt: 2, runs: [fixRun(99, HEAD)], jobsByRun: jobs([[99, [job(1), job(2, null)]]]) }, /already had a fix run/],
    [{ runs: [fixRun(11, OLD), fixRun(12, 'e'.repeat(40))], jobsByRun: jobs([[11, [job(1)]], [12, [job(1)]]]) }, /2 fix attempts since ready was last applied/],
    [{ runs: [fixRun(11, OLD)], jobsByRun: jobs([[11, [job(1), job(2)]]]) }, /2 fix attempts/],
  ]) {
    const decision = decideFix(facts(overrides));
    assert.equal(decision.run, false, String(reason));
    assert.match(decision.reason, reason);
  }
});

test('runs before the owner last applied ready don\'t count, so ready resets the cap', () => {
  const before = { created_at: '2026-12-08T09:59:59Z' };
  assert.equal(decideFix(facts({ runs: [fixRun(11, OLD, before), fixRun(12, HEAD, before)], jobsByRun: jobs([[11, [job(1)]], [12, [job(1)]]]) })).run, true);
});

test('runs whose fix job was skipped, as on a passing or label-triggered Build, cost nothing', () => {
  const skipped = [11, 12, 13].map(id => [id, [job(1, 'skipped')]]);
  assert.equal(decideFix(facts({ runs: [fixRun(11, HEAD), fixRun(12, HEAD), fixRun(13, OLD)], jobsByRun: jobs(skipped) })).run, true);
});

test('the script reads the API and writes its outputs', async () => {
  const API = 'https://api.example.test';
  const base = `${API}/repos/${REPO}`;
  const requests = [];
  const answers = {
    [`${base}/actions/runs/5/attempts/2/jobs?per_page=100`]: { total_count: 3, jobs: [{ name: 'Build', conclusion: 'failure' }, { name: 'Mutation testing', conclusion: 'success' }, { name: 'Image', conclusion: 'success' }] },
    [`${base}/issues/4`]: { number: 4, state: 'open', user: OWNER, labels: [] },
    [`${base}/pulls?state=open&head=acme%3Afactory%2Fissue-4`]: [{ number: 30, head: { sha: HEAD } }],
    [`${base}/issues/4/comments?per_page=100&page=1`]: facts().comments,
    [`${base}/issues/4/events?per_page=100&page=1`]: facts().events.map(e => ({ ...e, id: 1 })),
    [`${base}/actions/runs/99`]: { ...fixRun(99, HEAD), workflow_id: 7 },
    [`${base}/actions/workflows/7/runs?event=workflow_run&created=%3E%3D2026-12-08T10%3A00%3A00Z&per_page=100&page=1`]: { total_count: 2, workflow_runs: [fixRun(99, HEAD), fixRun(11, OLD)] },
    [`${base}/actions/runs/99/jobs?filter=all&per_page=100`]: { total_count: 1, jobs: [job(1, null)] },
    [`${base}/actions/runs/11/jobs?filter=all&per_page=100`]: { total_count: 2, jobs: [job(1, 'skipped', { name: 'Decide' }), job(1)] },
  };
  const fetchImpl = async url => {
    requests.push(url);
    if (!(url in answers)) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => answers[url] };
  };
  const env = {
    GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: 'event.json', GITHUB_API_URL: API, GITHUB_REPOSITORY: REPO,
    GITHUB_RUN_ID: '99', GITHUB_RUN_ATTEMPT: '1', GITHUB_TOKEN: 't', OWNER_USER_IDS: '1', IMPLEMENTER_APP_SLUG: APP, FIX_JOBS: 'Build, Mutation testing',
  };
  const result = await run({ env, fetchImpl, readEvent: () => ({ workflow_run: workflowRun() }) });
  assert.deepEqual(result.outputs, { run: 'true', issue: '4', pr: '30', head: HEAD });
  assert.match(result.lines[0], /fix attempt 2 of 2/);
  assert.equal(requests.length, Object.keys(answers).length);

  const skipped = await run({ env, fetchImpl, readEvent: () => ({ workflow_run: workflowRun({ conclusion: 'success' }) }) });
  assert.deepEqual(skipped.outputs, { run: 'false' });

  await assert.rejects(run({ env: { ...env, GITHUB_EVENT_NAME: 'pull_request' }, fetchImpl }), /must run on workflow_run/);
  await assert.rejects(run({ env: { ...env, FIX_JOBS: ' , ' }, fetchImpl }), /FIX_JOBS is empty/);
  answers[`${base}/actions/runs/5/attempts/2/jobs?per_page=100`].jobs[2].conclusion = 'failure';
  const image = await run({ env, fetchImpl, readEvent: () => ({ workflow_run: workflowRun() }) });
  assert.deepEqual(image.outputs, { run: 'false', notify: 'true', notice: 'other-job', issue: '4', head: HEAD });
  assert.match(image.lines[0], /"Image" failed, which a fix run doesn't take: that's for the owner\. Posting a notice/);
  answers[`${base}/issues/4/comments?per_page=100&page=1`].push({ user: APP_USER, body: `Over to you.\n\n${noticeMarker(HEAD)}` });
  const again = await run({ env, fetchImpl, readEvent: () => ({ workflow_run: workflowRun() }) });
  assert.deepEqual(again.outputs, { run: 'false' });
  assert.match(again.lines[0], /already has a notice/);
  const comments = answers[`${base}/issues/4/comments?per_page=100&page=1`];
  comments.splice(0, comments.length, { user: APP_USER, body: withMarker('Blocked.', { kind: 'implement', outcome: 'blocked', head: HEAD }) });
  const blocked = await run({ env, fetchImpl, readEvent: () => ({ workflow_run: workflowRun() }) });
  assert.deepEqual(blocked.outputs, { run: 'false' }, 'a failure in another job after a blocked run is the owner\'s already');
  assert.match(blocked.lines[0], /"Image" failed/);
  await assert.rejects(run({ env: { ...env, IMPLEMENTER_APP_SLUG: `${APP}[bot]` }, fetchImpl }), /IMPLEMENTER_APP_SLUG must be/);
  await assert.rejects(run({ env: { ...env, GITHUB_RUN_ATTEMPT: '' }, fetchImpl }), /GITHUB_RUN_ATTEMPT must be set/);
});

test('a runs list past what the API returns fails closed', async () => {
  const fetchImpl = async url => ({
    ok: true, status: 200,
    json: async () => (url.includes('/workflows/') ? { total_count: 1001, workflow_runs: [] } : {}),
  });
  const { fetchFixRuns } = await import('../fix-trigger.mjs');
  await assert.rejects(fetchFixRuns({ apiUrl: 'https://a', repository: REPO, token: 't', fetchImpl, workflowId: 7, since: READY_AT }), /1001 runs/);
  const full = async () => ({ ok: true, status: 200, json: async () => ({ workflow_runs: Array.from({ length: 100 }, (_, i) => fixRun(i, OLD)) }) });
  await assert.rejects(fetchFixRuns({ apiUrl: 'https://a', repository: REPO, token: 't', fetchImpl: full, workflowId: 7, since: READY_AT }), /more than 1000 runs/);
});

test('the fix job rechecks the issue and PR just before it acts', async () => {
  const API = 'https://api.example.test';
  const base = `${API}/repos/${REPO}`;
  const BUILD_DONE = '2026-12-08T11:00:00Z';
  const answer = (issue, pulls, events = []) => async url => {
    const json = url === `${base}/issues/4` ? issue
      : url.startsWith(`${base}/pulls?`) ? pulls
      : url.startsWith(`${base}/issues/4/events`) ? events
      : url === `${base}/actions/runs/5/attempts/2` ? { updated_at: BUILD_DONE } : undefined;
    return json === undefined ? { ok: false, status: 404, json: async () => ({}) } : { ok: true, status: 200, json: async () => json };
  };
  const env = {
    GITHUB_RUN_ATTEMPT: '1', FIX_ISSUE: '4', FIX_HEAD: HEAD, OWNER_USER_IDS: '1', BUILD_RUN_ID: '5', BUILD_RUN_ATTEMPT: '2',
    GITHUB_API_URL: API, GITHUB_REPOSITORY: REPO, GITHUB_TOKEN: 't',
  };
  const open = { number: 4, state: 'open', user: OWNER, labels: [] };
  const pr = [{ number: 30, head: { sha: HEAD } }];

  assert.deepEqual((await recheck({ env, fetchImpl: answer(open, pr) })).outputs, { run: 'true', issue: '4', 'size-approved': 'false' });
  const approved = { ...open, labels: [{ name: 'size-approved' }] };
  const approval = [{ id: 1, event: 'labeled', label: { name: 'size-approved' }, actor: OWNER, created_at: READY_AT }];
  assert.equal((await recheck({ env, fetchImpl: answer(approved, pr, approval) })).outputs['size-approved'], 'true');

  for (const [overrides, issue, pulls, reason] of [
    [{ GITHUB_RUN_ATTEMPT: '2' }, open, pr, /attempt 2 of the run/],
    [{}, { ...open, labels: [{ name: 'ready' }] }, pr, /has ready now/],
    [{}, { ...open, state: 'closed' }, pr, /#4 is closed/],
    [{}, { ...open, user: { id: 2, login: 'someone' } }, pr, /opened by someone/],
    [{}, open, [{ number: 30, head: { sha: OLD } }], /has moved on/],
    [{}, open, [], /has moved on/],
  ]) {
    const result = await recheck({ env: { ...env, ...overrides }, fetchImpl: answer(issue, pulls) });
    assert.deepEqual(result.outputs, { run: 'false' }, String(reason));
    assert.match(result.lines[0], reason);
  }
  const readyEvent = at => ({ id: 2, event: 'labeled', label: { name: 'ready' }, actor: OWNER, created_at: at });
  const late = await recheck({ env, fetchImpl: answer(open, pr, [readyEvent('2026-12-08T11:05:00Z')]) });
  assert.deepEqual(late.outputs, { run: 'false' });
  assert.match(late.lines[0], /applied ready to #4 after Build failed/);
  assert.equal((await recheck({ env, fetchImpl: answer(open, pr, [readyEvent(BUILD_DONE)]) })).outputs.run, 'false', 'the same second counts as after');
  assert.equal((await recheck({ env, fetchImpl: answer(open, pr, [readyEvent(READY_AT)]) })).outputs.run, 'true', 'a ready from before the failure is the one the decision counted from');
  await assert.rejects(recheck({ env: { ...env, BUILD_RUN_ATTEMPT: '0' }, fetchImpl: answer(open, pr) }), /must name the failed Build attempt/);
  await assert.rejects(recheck({ env: { ...env, FIX_HEAD: 'main' }, fetchImpl: answer(open, pr) }), /FIX_HEAD must be a commit SHA/);
  await assert.rejects(recheck({ env: { ...env, FIX_ISSUE: '' }, fetchImpl: answer(open, pr) }), /FIX_ISSUE must be an issue number/);
});

test('only failures in the jobs a fix run takes start one; any other failed job is the owner\'s', () => {
  const fixJobs = parseFixJobs('Build, Mutation testing');
  assert.deepEqual(fixJobs, ['Build', 'Mutation testing']);
  const jobs = conclusions => conclusions.map(([name, conclusion]) => ({ name, conclusion }));
  assert.equal(failedJobsProblem(jobs([['Build', 'failure'], ['Image', 'success']]), fixJobs), null);
  assert.equal(failedJobsProblem(jobs([['Mutation testing', 'timed_out']]), fixJobs), null);
  assert.match(failedJobsProblem(jobs([['Build', 'failure'], ['Image', 'failure']]), fixJobs), /"Image" failed/);
  assert.match(failedJobsProblem(jobs([['Build', 'success'], ['Image', 'cancelled']]), fixJobs), /no job failed/);
  assert.match(failedJobsProblem(jobs([['build', 'failure']]), fixJobs), /"build" failed/, 'names match exactly');
});

test('the cap and a failure in another job tell the owner, once per head', () => {
  const capped = facts({ runs: [fixRun(11, OLD), fixRun(12, 'e'.repeat(40))], jobsByRun: jobs([[11, [job(1)]], [12, [job(1)]]]) });
  const decision = decideFix(capped);
  assert.equal(decision.run, false);
  assert.equal(decision.notice, 'cap');
  assert.equal(decideFix(facts({ issue: { state: 'closed', user: OWNER, labels: [] } })).notice, undefined, 'other stops are the owner\'s already');

  const notice = { user: APP_USER, body: `Over to you.\n\n${noticeMarker(HEAD)}` };
  assert.equal(noticePosted([notice], APP, HEAD), true);
  assert.equal(noticePosted([notice], APP, OLD), false, 'another head gets its own');
  assert.equal(noticePosted([{ ...notice, user: OWNER }], APP, HEAD), false, 'only the App\'s notice counts');
  assert.equal(noticePosted([{ ...notice, body: `${noticeMarker(HEAD)}\nquoted` }], APP, HEAD), false, 'only a last line counts');
  assert.deepEqual(decideFix(facts({ comments: [...facts().comments, notice] })).run, true, 'a notice doesn\'t hide the run marker before it');
});

test('a notice only where it would have been the loop\'s turn', () => {
  const ran = { run: true }, capped = { run: false, notice: 'cap' }, other = { run: false };
  assert.equal(noticeFor({ otherJobs: false, decision: ran }), null);
  assert.equal(noticeFor({ otherJobs: false, decision: capped }), 'cap');
  assert.equal(noticeFor({ otherJobs: false, decision: other }), null);
  assert.equal(noticeFor({ otherJobs: true, decision: ran }), 'other-job');
  assert.equal(noticeFor({ otherJobs: true, decision: capped }), 'other-job', 'the failure the loop can\'t take is the one to name');
  assert.equal(noticeFor({ otherJobs: true, decision: other }), null);
});
