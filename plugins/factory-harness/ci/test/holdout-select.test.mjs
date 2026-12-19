import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { select } from '../holdout-select.mjs';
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
