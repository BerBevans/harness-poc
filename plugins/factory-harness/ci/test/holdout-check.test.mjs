import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../holdout-check.mjs';

const SHA = 'a'.repeat(40);
const KEY = `pr-9-${SHA}-`;
const env = (overrides = {}) => ({
  GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: 'event.json', GITHUB_API_URL: 'https://api', GITHUB_REPOSITORY: 'o/product',
  GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1', HOLDOUT_REPOSITORY: 'o/private', HOLDOUT_TOKEN: 't', ...overrides,
});
const event = (head = {}) => () => ({
  action: 'synchronize', pull_request: { number: 9, head: { ref: 'factory/issue-5-jobs', sha: SHA, repo: { full_name: 'o/product' }, ...head } },
});
const aRun = (request, status, conclusion = null) =>
  ({ display_title: `Holdouts ${request}`, status, conclusion, html_url: 'https://github.com/o/private/actions/runs/1' });

/** Answers each listing with the next entry of `listings` (the last one repeats) and records dispatches. */
function fakeGitHub(listings, dispatchStatus = 204) {
  const dispatches = [];
  let listed = 0;
  return {
    dispatches,
    fetchImpl: async (url, options) => {
      if (options.method === 'POST') {
        assert.equal(url, 'https://api/repos/o/private/actions/workflows/holdouts.yml/dispatches');
        dispatches.push(JSON.parse(options.body));
        return { ok: dispatchStatus < 300, status: dispatchStatus };
      }
      assert.match(url, /^https:\/\/api\/repos\/o\/private\/actions\/workflows\/holdouts\.yml\/runs\?event=workflow_dispatch&branch=main&/);
      const runs = listings[Math.min(listed++, listings.length - 1)];
      return { ok: true, status: 200, json: async () => ({ workflow_runs: runs }) };
    },
  };
}

/** Runs the check on a clock that only sleeping moves. */
function check({ github = fakeGitHub([[]]), readEvent = event(), ...overrides } = {}) {
  let clock = 0;
  return run({ env: env(overrides), readEvent, fetchImpl: github.fetchImpl, sleep: async ms => { clock += ms; }, now: () => clock });
}

test('a push starts a run for the PR\'s issue and head commit, and waits for its result', async () => {
  const request = `${KEY}77-1`;
  const github = fakeGitHub([[], [], [aRun(request, 'queued')], [aRun(request, 'in_progress')], [aRun(request, 'completed', 'success')]]);
  const result = await check({ github });
  assert.deepEqual(github.dispatches, [{ ref: 'main', inputs: { request, sha: SHA, issue: '5' } }]);
  assert.equal(result.passed, true);
});

test('a label event takes the commit\'s existing result, so it can\'t turn a failure into a pass', async () => {
  const github = fakeGitHub([[aRun(`${KEY}50-1`, 'completed', 'failure'), aRun(`${KEY}40-1`, 'completed', 'success')]]);
  const result = await check({ github });
  assert.deepEqual(github.dispatches, []);
  assert.equal(result.passed, false, 'the newest run counts');
});

test('an existing run that hasn\'t finished is waited for, not started again', async () => {
  const github = fakeGitHub([[aRun(`${KEY}50-1`, 'in_progress')], [aRun(`${KEY}50-1`, 'completed', 'success')]]);
  assert.equal((await check({ github })).passed, true);
  assert.deepEqual(github.dispatches, []);
});

test('rerunning the job starts a new run and ignores the old result', async () => {
  const old = aRun(`${KEY}77-1`, 'completed', 'failure');
  const github = fakeGitHub([[old], [aRun(`${KEY}77-2`, 'completed', 'success'), old]]);
  const result = await check({ github, GITHUB_RUN_ATTEMPT: '2' });
  assert.equal(github.dispatches[0].inputs.request, `${KEY}77-2`);
  assert.equal(result.passed, true);
});

test('another PR\'s run, or another commit\'s, is never taken as this one\'s', async () => {
  const others = [aRun(`pr-99-${SHA}-1-1`, 'completed', 'success'), aRun(`pr-9-${'b'.repeat(40)}-1-1`, 'completed', 'success')];
  const github = fakeGitHub([others, [aRun(`${KEY}77-1`, 'completed', 'failure'), ...others]]);
  assert.equal((await check({ github })).passed, false);
  assert.equal(github.dispatches.length, 1);
});

test('only a success passes, and the log says nothing about why a run failed', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure', 'skipped']) {
    const result = await check({ github: fakeGitHub([[aRun(`${KEY}1-1`, 'completed', conclusion)]]) });
    assert.equal(result.passed, false, conclusion);
    assert.equal(result.lines.length, 2, conclusion);
  }
});

test('PRs that aren\'t from the repo\'s own factory branches pass without a run or a token', async () => {
  const heads = [{ ref: 'dependabot/nuget/xunit' }, { ref: 'my-factory/issue-5' }, { repo: { full_name: 'someone/product' } }, { repo: null }];
  for (const head of heads) {
    const github = fakeGitHub([[]]);
    const result = await check({ github, readEvent: event(head), HOLDOUT_TOKEN: '' });
    assert.equal(result.passed, true, JSON.stringify(head));
    assert.deepEqual(github.dispatches, []);
  }
});

test('it fails closed when the run can\'t start, never appears or never finishes', async () => {
  await assert.rejects(check({ HOLDOUT_TOKEN: '' }), /HOLDOUT_TOKEN is empty/);
  await assert.rejects(check({ github: fakeGitHub([[]], 403) }), /403 starting the holdouts/);
  await assert.rejects(check({ github: fakeGitHub([[]]) }), /never appeared/);
  await assert.rejects(check({ github: fakeGitHub([[aRun(`${KEY}1-1`, 'in_progress')]]) }), /didn't finish in time/);
});

test('it refuses pull_request, where a PR could change the workflow', async () => {
  await assert.rejects(check({ GITHUB_EVENT_NAME: 'pull_request' }), /must run on pull_request_target/);
});
