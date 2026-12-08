import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { composeBody } from '../lib/spec-body.mjs';
import { decideReview, issueSpec, refuseLinks, run } from '../review-input.mjs';

const OWNER = 101;
const repo = { full_name: 'owner/product' };
const prEvent = (overrides = {}, action = 'opened') => ({
  action,
  pull_request: { number: 7, draft: false, head: { ref: 'factory/issue-4', repo }, base: { repo }, ...overrides },
});

test('a factory PR in this repo that is not a draft starts a review of its issue', () => {
  for (const action of ['opened', 'reopened', 'ready_for_review', 'synchronize']) {
    assert.deepEqual(decideReview({ eventName: 'pull_request', event: prEvent({}, action) }),
      { run: true, reason: '#7 is the factory\'s PR for #4.', issue: 4 }, action);
  }
});

test('drafts, forks, other branches, other actions and other events are not reviewed', () => {
  const cases = [
    ['pull_request', prEvent({ draft: true }), /is a draft/],
    ['pull_request', prEvent({ head: { ref: 'factory/issue-4', repo: { full_name: 'someone/product' } } }), /another repo/],
    ['pull_request', prEvent({ head: { ref: 'feature/issue-4', repo } }), /isn't a factory branch/],
    ['pull_request', prEvent({ head: { ref: 'factory/issue-4-extra', repo } }), /isn't a factory branch/],
    ['pull_request', prEvent({ head: { ref: 'factory/issue-04', repo } }), /isn't a factory branch/],
    ['pull_request', prEvent({}, 'closed'), /closed event doesn't start/],
    ['pull_request_target', prEvent(), /pull_request_target event doesn't start/],
    ['issues', { action: 'labeled', issue: { number: 4 } }, /issues event doesn't start/],
  ];
  for (const [eventName, event, reason] of cases) {
    const decision = decideReview({ eventName, event });
    assert.equal(decision.run, false, String(reason));
    assert.match(decision.reason, reason);
  }
});

test('the spec is read from the issue body as it is now, and only from the owner\'s issues', () => {
  const issue = { number: 4, user: { id: OWNER, login: 'owner' }, body: composeBody('# Spec\n\nScenario one.', 'Please build it.') };
  assert.deepEqual(issueSpec({ issue, ownerUserIds: [OWNER] }), { spec: '# Spec\n\nScenario one.\n' });
  assert.match(issueSpec({ issue: { ...issue, user: { id: 5, login: 'someone' } }, ownerUserIds: [OWNER] }).problem, /opened by someone/);
  assert.match(issueSpec({ issue: { ...issue, body: 'Just a request.' }, ownerUserIds: [OWNER] }).problem, /#4 has no spec/);
});

function setup({ issue = {}, head = 'merge-sha' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-input-'));
  const inputFile = path.join(dir, '.factory/run/input.md');
  fs.mkdirSync(path.dirname(inputFile), { recursive: true });
  fs.writeFileSync(path.join(dir, '.factory/run/review.md'), 'planted by the PR');
  const body = composeBody('# Spec\n\nScenario one.', 'Please build it.');
  const fetchImpl = async () => ({ ok: true, json: async () => ({ number: 4, title: 'Check tokens', user: { id: OWNER }, body, ...issue }) });
  const env = { OWNER_USER_IDS: String(OWNER), GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: 'merge-sha', GITHUB_API_URL: 'https://api', GITHUB_REPOSITORY: 'owner/product' };
  const revParse = rev => ({ HEAD: head, 'HEAD^1': 'base-sha', 'HEAD^2': 'head-sha' })[rev];
  return { dir, inputFile, call: () => run({ inputFile, env, fetchImpl, readEvent: () => prEvent(), revParse }) };
}

test('a review starts from an empty run folder with the spec, and names the issue, PR and first parent', async () => {
  const { dir, inputFile, call } = setup();
  const result = await call();
  assert.deepEqual(result.outputs, { run: 'true', issue: '4', pr: '7', 'base-sha': 'base-sha', 'head-sha': 'head-sha' });
  assert.deepEqual(fs.readdirSync(path.dirname(inputFile)), ['input.md']);
  const input = fs.readFileSync(inputFile, 'utf8');
  assert.match(input, /^# Review of PR #7 for issue #4: Check tokens\n/);
  assert.match(input, /`git diff HEAD\^1 HEAD`/);
  assert.match(input, /## The issue's spec, as it is now\n\n# Spec\n\nScenario one.\n/);
  assert.doesNotMatch(input, /Please build it/, 'the original request is left out');
  fs.rmSync(dir, { recursive: true });
});

test('a checkout that is not the merge commit fails, and so does a factory PR whose issue has no spec', async () => {
  await assert.rejects(setup({ head: 'other-sha' }).call(), /isn't the PR's merge commit, merge-sha/);
  const result = await setup({ issue: { body: 'No spec yet.' } }).call();
  assert.deepEqual(result, { passed: false, lines: ['::error::Can\'t review: #4 has no spec.'], outputs: { run: 'false' } });
});

test('a run folder reached through a link the PR committed is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-links-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'review-outside-'));
  fs.symlinkSync(outside, path.join(dir, '.factory'));
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.throws(() => refuseLinks('.factory/run/input.md'), /\.factory is a symbolic link in the PR/);
    fs.rmSync('.factory');
    fs.mkdirSync('.factory');
    fs.symlinkSync(outside, '.factory/run');
    assert.throws(() => refuseLinks('.factory/run/input.md'), /run is a symbolic link in the PR/);
    fs.rmSync('.factory/run');
    assert.doesNotThrow(() => refuseLinks('.factory/run/input.md'), 'a missing folder is fine');
  } finally {
    process.chdir(cwd);
  }
});
