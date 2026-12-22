import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { select, selectShipped } from '../holdout-select.mjs';
import { blobSha, hasNoHoldouts, versionMark } from '../lib/holdout-files.mjs';

const SCENARIOS = '# Holdout scenarios for issue 5: Add jobs\n\n### 1. A café\n\n- **Given** one\n';
const FILE = 'tests/P/Issue5Tests.cs';
const tests = (scenarios = SCENARIOS) => `${versionMark(5, blobSha(scenarios))}\nclass Issue5Tests;\n`;
const run = (files, env = {}) =>
  select({ ISSUE_NUMBER: '5', TEST_PROJECT: 'tests/P', ...env }, file => files[file] ?? null);

test('approved scenarios with tests written from them run that issue\'s tests only', () => {
  const result = run({ 'scenarios/issue-5.md': SCENARIOS, [FILE]: tests() });
  assert.deepEqual([result.passed, result.filter], [true, 'FullyQualifiedName~.Issue5Tests.']);
});

test('an approved None passes with nothing to run', () => {
  const result = run({ 'scenarios/issue-5.md': '# Holdout scenarios for issue 5: Docs\n\nNone: nobody can see it.\n' });
  assert.deepEqual([result.passed, result.filter], [true, '']);
  assert.equal(hasNoHoldouts(`${SCENARIOS}\nNone: of these`), false);
});

test('it fails without approved scenarios, without tests, and with tests for another version', () => {
  const problems = [
    [{}, /no approved holdouts/],
    [{ [FILE]: tests() }, /no approved holdouts/],
    [{ 'scenarios/issue-5.md': SCENARIOS }, /their tests aren't/],
    [{ 'scenarios/issue-5.md': `${SCENARIOS}edited`, [FILE]: tests() }, /wasn't written from the current/],
    [{ 'scenarios/issue-5.md': SCENARIOS, [FILE]: 'class Issue5Tests;' }, /wasn't written from the current/],
  ];
  for (const [files, problem] of problems) {
    const result = run(files);
    assert.deepEqual([result.passed, result.filter], [false, undefined]);
    assert.match(result.lines[0], problem);
  }
});

test('a missing or odd issue number is an error, never an empty filter', () => {
  for (const issue of [undefined, '', '0', '5|x', '../5']) assert.throws(() => run({}, { ISSUE_NUMBER: issue }), /issue number/);
});

test('the version is git\'s own ID for the file', () => {
  const sha = execFileSync('git', ['hash-object', '--stdin'], { input: SCENARIOS, encoding: 'utf8' }).trim();
  assert.equal(blobSha(SCENARIOS), sha);
});

const NONE = '# Holdout scenarios\n\nNone: nobody can see it.\n';
const COMPLETED = { state: 'closed', state_reason: 'completed' };
/** Issues as { number: { state, scenarios, tests } }: the scenarios default to approved ones, with tests that match. */
function shipped(issues, { env = {} } = {}) {
  const files = {};
  for (const [issue, { scenarios = SCENARIOS, tests: text = `${versionMark(issue, blobSha(scenarios))}\n` }] of Object.entries(issues)) {
    files[`scenarios/issue-${issue}.md`] = scenarios;
    if (text !== null) files[`tests/P/Issue${issue}Tests.cs`] = text;
  }
  const asked = [];
  const fetchImpl = async url => {
    asked.push(url);
    const found = issues[url.split('/').at(-1)].state;
    return found ? new Response(JSON.stringify(found)) : new Response('', { status: 404 });
  };
  const result = selectShipped(
    { ISSUE_NUMBER: '5', TEST_PROJECT: 'tests/P', PRODUCT_REPOSITORY: 'o/product', GITHUB_API_URL: 'https://api.test', ...env },
    { readFile: file => files[file] ?? null, scenarioFiles: () => ['README.md', ...Object.keys(issues).map(issue => `issue-${issue}.md`)], fetchImpl });
  return { result, asked };
}

test('shipped issues\' tests run again, but not the PR\'s own or those of an unfinished issue', async () => {
  const { result, asked } = shipped({
    5: { state: COMPLETED }, 103: { state: COMPLETED }, 9: { state: COMPLETED },
    7: { state: { state: 'open', state_reason: null } }, 8: { state: { state: 'closed', state_reason: 'not_planned' } },
  });
  const { passed, classes, lines } = await result;
  assert.deepEqual([passed, classes], [true, ['Issue9Tests', 'Issue103Tests']]);
  assert.match(lines.join('\n'), /Leaving out issue 7, .*open[\s\S]*Leaving out issue 8, .*closed \(not_planned\)/);
  assert.ok(asked.every(url => url.startsWith('https://api.test/repos/o/product/issues/')) && !asked.some(url => url.endsWith('/5')));
});

test('a shipped issue with an approved None has nothing to run', async () => {
  const { passed, classes } = await shipped({ 9: { state: COMPLETED, scenarios: NONE, tests: null } }).result;
  assert.deepEqual([passed, classes], [true, []]);
});

test('a shipped issue whose tests are missing or out of date fails, and an unfinished one doesn\'t', async () => {
  for (const tests of [null, 'class Issue9Tests;']) {
    const failed = await shipped({ 9: { state: COMPLETED, tests } }).result;
    assert.deepEqual([failed.passed, failed.classes], [false, undefined]);
    assert.match(failed.lines.at(-1), /::error::.*(9's scenarios are approved|Issue9Tests)/);
    assert.equal((await shipped({ 9: { state: { state: 'open' }, tests } }).result).passed, true);
  }
});

test('an issue that can\'t be read is an error, never left out', async () => {
  await assert.rejects(shipped({ 9: { state: null } }).result, /404/);
  await assert.rejects(shipped({}, { env: { PRODUCT_REPOSITORY: 'product' } }).result, /owner\/name/);
});
