import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../holdout-report.mjs';

const COMMIT = 'abcdef0'.padEnd(40, '1');
const env = { GITHUB_API_URL: 'https://api', GITHUB_REPOSITORY: 'o/private', GITHUB_TOKEN: 't', PR_NUMBER: '12', PRODUCT_COMMIT: COMMIT };
const result = (name, outcome, message = '') => ({ name: `House.Holdouts.Issue5Tests.${name}`, outcome, message });

async function report(results, overrides = {}) {
  const sent = [];
  const fetchImpl = async (url, { method, body }) => {
    sent.push({ call: `${method} ${url}`, body: JSON.parse(body).body });
    return { ok: true, status: 201, json: async () => ({}) };
  };
  return { ...await run({ results, env: { ...env, ...overrides }, fetchImpl }), sent };
}

test('failures and passes are listed apart, and failures don\'t fail the step', async () => {
  const { passed, sent } = await report([
    result('AJobIsListed(title: "a.b")', 'Failed', 'Expected one `button` "Add"\n  but found 0.'), result('AStrangerIsRefused', 'Passed'), result('Odd', 'NotExecuted'),
  ]);
  assert.equal(passed, true);
  assert.equal(sent[0].call, 'POST https://api/repos/o/private/issues/12/comments');
  const [failed, passing] = sent[0].body.split('**Already pass: 1.**');
  assert.match(failed, /\(abcdef0\).*\n\n\*\*Didn't pass: 2\.\*\*/);
  assert.match(failed, /- `AJobIsListed\(title: "a\.b"\)`: `Expected one 'button' "Add" but found 0\.`\n- `Odd`: `NotExecuted`/);
  assert.match(passing, /- `AStrangerIsRefused`/);
});

test('no results is reported, and fails', async () => {
  const { passed, sent } = await report([]);
  assert.equal(passed, false);
  assert.match(sent[0].body, /produced no results/);
});

test('a bad PR number or commit is refused', async () => {
  await assert.rejects(report([], { PR_NUMBER: '' }), /PR_NUMBER/);
  await assert.rejects(report([], { PRODUCT_COMMIT: 'main' }), /PRODUCT_COMMIT/);
});
