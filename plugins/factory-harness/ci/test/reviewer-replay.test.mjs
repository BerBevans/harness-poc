import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CASES, matrix, readIssue, replayRecord, specAt, writeInput } from '../../../../.github/reviewer-replay/replay.mjs';
import { composeBody } from '../lib/spec-body.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/reviewer-replay.yml'), 'utf8');
const ACTION = fs.readFileSync(path.join(ROOT, 'actions/review/action.yml'), 'utf8');

const EDITS = [
  { editedAt: '2026-12-03T10:00:00Z', diff: composeBody('## Summary\n\nLater spec.', 'Request') },
  { editedAt: '2026-12-01T10:00:00Z', diff: 'Request' },
  { editedAt: '2026-12-02T10:00:00Z', diff: composeBody('## Summary\n\nReviewed spec.', 'Request') },
];
const ENV = { PRODUCT_REPOSITORY: 'owner/product', GITHUB_GRAPHQL_URL: 'https://api.test/graphql', GITHUB_TOKEN: 't' };
const answer = (edits, hasNextPage = false) => async () => Response.json({
  data: { repository: { issue: { title: 'Jobs', userContentEdits: { pageInfo: { hasNextPage }, nodes: edits } } } },
});

test('each chosen case runs as many times as asked', () => {
  const cases = [{ name: 'a', mergeSha: '1' }, { name: 'b', mergeSha: '2' }];
  assert.deepEqual(matrix({ names: 'b, b', repeats: '2', cases }), [
    { name: 'b', mergeSha: '2', prompt: 'reviewer', attempt: 1 }, { name: 'b', mergeSha: '2', prompt: 'reviewer', attempt: 2 },
  ]);
  assert.deepEqual(matrix({ names: 'all', repeats: '1', cases }).map(job => job.name), ['a', 'b']);
});

test('each prompt reviews every chosen case, and an unknown prompt starts nothing', () => {
  const jobs = prompts => matrix({ names: 'a', repeats: '2', prompts, cases: [{ name: 'a', mergeSha: '1' }] }).map(job => `${job.prompt} ${job.attempt}`);
  assert.deepEqual(jobs('reviewer-tests, reviewer-code'), ['reviewer-tests 1', 'reviewer-tests 2', 'reviewer-code 1', 'reviewer-code 2']);
  for (const prompts of ['reviewer-nope', 'implementer', '../prompts/reviewer']) assert.throws(() => jobs(prompts), /no reviewer prompt called/);
  assert.throws(() => jobs(' '), /at least one prompt/);
});

test('an unknown case or a bad repeat count starts nothing', () => {
  assert.throws(() => matrix({ names: 'nope', repeats: '1' }), /no case called "nope"/);
  assert.throws(() => matrix({ names: ' ', repeats: '1' }), /at least one case/);
  for (const repeats of ['0', '6', '1.5', 'x', undefined]) assert.throws(() => matrix({ names: 'all', repeats }), /Repeats must be/);
});

test('the spec is the one the reviewer saw, not a later edit', () => {
  assert.equal(specAt(EDITS, '2026-12-02T12:00:00Z'), '## Summary\n\nReviewed spec.\n');
  assert.throws(() => specAt(EDITS, '2026-12-01T12:00:00Z'), /had no spec/);
  assert.throws(() => specAt(EDITS, '2026-11-01T12:00:00Z'), /had no spec/);
});

test('an unreadable or partial edit history fails the replay', async () => {
  const read = fetchImpl => readIssue({ issue: 1, env: ENV, fetchImpl });
  await assert.rejects(read(answer(EDITS, true)), /more edits than one page/);
  await assert.rejects(read(async () => Response.json({ errors: [{ message: 'no' }] })), /Couldn't read the edits/);
  await assert.rejects(read(async () => new Response('', { status: 502 })), /returned 502/);
});

test('the input holds the spec as reviewed, and only for the case\'s own merge commit', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
  const before = process.cwd();
  process.chdir(folder);
  t.after(() => { process.chdir(before); fs.rmSync(folder, { recursive: true }); });
  const cases = [{ name: 'a', pr: 7, issue: 5, mergeSha: 'merge', headSha: 'head', reviewedAt: '2026-12-02T12:00:00Z' }];
  const commits = { HEAD: 'merge', 'HEAD^1': 'base', 'HEAD^2': 'head' };
  const write = revs => writeInput({ name: 'a', env: ENV, fetchImpl: answer(EDITS), revParse: rev => revs[rev], cases });

  assert.deepEqual(await write(commits), { pr: 7, issue: 5, 'head-sha': 'head', 'base-sha': 'base' });
  const input = fs.readFileSync('.factory/run/input.md', 'utf8');
  assert.match(input, /PR #7 for issue #5: Jobs[\s\S]*Reviewed spec\./);
  assert.doesNotMatch(input, /Later spec/);
  await assert.rejects(write({ ...commits, HEAD: 'other' }), /isn't a's merge commit/);
  await assert.rejects(write({ ...commits, 'HEAD^2': 'other' }), /isn't a's merge commit/);
});

test('the kept findings name the case, the prompt, the model and the harness commit', () => {
  const env = { CASE: 'a', ATTEMPT: '2', PROMPT: 'reviewer', MODEL: 'opus', GITHUB_SHA: 'abc' };
  assert.deepEqual(replayRecord(env), { case: 'a', attempt: 2, prompt: 'reviewer', model: 'opus', harnessSha: 'abc' });
  assert.throws(() => replayRecord({ ...env, MODEL: '' }), /model is missing/);
});

test('the harness is checked out beside the product, so its CLAUDE.md isn\'t in a parent folder', () => {
  assert.match(WORKFLOW.slice(WORKFLOW.indexOf('  replay:')), /actions\/checkout@v7\n\s+with:\n\s+persist-credentials: false\n\s+path: harness\n/);
});

test('every case is complete and named once', () => {
  assert.equal(new Set(CASES.map(c => c.name)).size, CASES.length);
  for (const c of CASES) {
    assert.match(c.mergeSha, /^[0-9a-f]{40}$/, c.name);
    assert.match(c.headSha, /^[0-9a-f]{40}$/, c.name);
    assert.ok(Number.isInteger(c.pr) && Number.isInteger(c.issue) && !Number.isNaN(Date.parse(c.reviewedAt)), c.name);
  }
});

test('a replay runs the reviewer with the action\'s rules and turn cap', () => {
  const rules = text => text.match(/^( *)AGENT_ALLOWED_TOOLS: \|\n((?:\1  .+\n)+)/m)[2].trim().split('\n').map(line => line.trim());
  assert.deepEqual(rules(WORKFLOW), rules(ACTION));
  const cap = ACTION.match(/max-turns:\n.*\n\s+default: '(\d+)'/)[1];
  assert.match(WORKFLOW, new RegExp(`AGENT_MAX_TURNS: '${cap}'`));
});

test('the reviewer can\'t see what came after the PR', () => {
  const step = WORKFLOW.slice(WORKFLOW.indexOf('- name: Check out the PR as it was'), WORKFLOW.indexOf('- name: Write the reviewer\'s input'));
  assert.match(step, /git fetch -q --no-tags "[^"]+" "\$MERGE_SHA"\n/);
  assert.doesNotMatch(WORKFLOW, /git remote add|repository: /);
});
