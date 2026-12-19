import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { citationProblems, testMethodNames } from '../lib/scenario-citations.mjs';
import { checkScenarios } from '../pr-scenarios.mjs';

const TESTS = new Set(['AddsAList', 'RenamesAList']);

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scenario-citations-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => assert.equal(spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).status, 0);
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  git('init', '-q');
  return { dir, git, write };
}

test('every line citing test methods that exist passes, whatever else the lines hold in backticks', () => {
  const body = [
    '## Summary', '', 'Lists. ## Scenarios isn\'t a heading here.', '',
    '## Scenarios', '',
    '- `GET /lists` answers `200`: `AddsAList`.',
    '  - A part: `ListTests.RenamesAList`, which asserts `200` for `/lists`.',
    '* Another: `AddsAList` and `RenamesAList`.',
    '', '## Assumptions', '', '- Not a scenario: `NotATest`.',
  ].join('\n');
  assert.deepEqual(citationProblems(body, TESTS), []);
});

test('a renamed test, a class, a line with no test and a line with no colon are each named by line', () => {
  const body = [
    '## Scenarios',
    '- Defaults: the assertions in `LocalIssuerTests` (the updated `TheStubListensOnLoopbackPort5100ByDefault`).',
    '- Checked by reading the diff.',
    '- Health: checked by hand, `200` and `/health`.',
    '- Renames: `RenamesAList`.',
  ].join('\n');
  assert.deepEqual(citationProblems(body, TESTS), [
    '`LocalIssuerTests` on Scenarios line 1 isn\'t a test method',
    '`TheStubListensOnLoopbackPort5100ByDefault` on Scenarios line 1 isn\'t a test method',
    'Scenarios line 2 cites no test',
    'Scenarios line 3 cites no test',
  ]);
});

test('a line introducing a scenario\'s parts needn\'t cite a test, but each part must, and a name it does cite is checked', () => {
  const body = [
    '## Scenarios',
    '- Signed out, `/` shows the picker:',
    '  - No cookie: `AddsAList`.',
    '  - A bad cookie: not tested.',
    '- Renaming: `OldName`',
    '  - Its part: `RenamesAList`.',
    '- Last, with no parts:',
    '- Refused: `AddsAList`.',
    '  - By the default client: same test.',
  ].join('\n');
  assert.deepEqual(citationProblems(body, TESTS), [
    'Scenarios line 3 cites no test',
    '`OldName` on Scenarios line 4 isn\'t a test method',
    'Scenarios line 6 cites no test',
    'Scenarios line 8 cites no test',
  ]);
});

test('a description with no Scenarios heading, or no lines under it, is a problem', () => {
  for (const body of ['## Summary\n\nLists.', '## Scenarios\n\nNone.\n\n## Assumptions\n\n- `AddsAList`: x.', '']) {
    assert.deepEqual(citationProblems(body, TESTS), ['the Scenarios list has no lines'], JSON.stringify(body));
  }
});

test('test methods are found at a commit, after other attributes and data rows, on one line, and not from other methods', t => {
  const r = repo(t);
  r.write('tests/ListTests.cs', [
    'public sealed class ListTests',
    '{',
    '    [Fact]',
    '    public void AddsAList() { }',
    '',
    '    [Theory]',
    ...Array.from({ length: 15 }, (_, n) => `    [InlineData(${n})]`),
    '    public async Task RenamesAList(int n) { }',
    '',
    '    [Fact(Skip = "later")]',
    '    public async ValueTask SkipsAList() { }',
    '',
    '    [Fact] public void ClosesAList() { }',
    '',
    '    private void Helper() { }',
    '}',
  ].join('\n'));
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'tests');
  r.write('tests/Later.cs', 'class Later\n{\n    [Fact]\n    public void NotCommitted() { }\n}\n');
  assert.deepEqual([...testMethodNames(r.dir, 'HEAD')].sort(), ['AddsAList', 'ClosesAList', 'RenamesAList', 'SkipsAList']);
  assert.deepEqual([...testMethodNames(r.dir)].sort(), ['AddsAList', 'ClosesAList', 'NotCommitted', 'RenamesAList', 'SkipsAList'], 'the worktree, untracked files included');
});

test('a repo with no tests, or a commit that doesn\'t exist, gives no names, so every citation fails', t => {
  const r = repo(t);
  r.write('src/A.cs', 'class A {}\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'a');
  assert.equal(testMethodNames(r.dir, 'HEAD').size, 0);
  assert.equal(testMethodNames(r.dir, '0'.repeat(40)).size, 0);
});

test('factory scenarios checks the worktree\'s pr.md against the worktree\'s tests', t => {
  const r = repo(t);
  assert.deepEqual(checkScenarios(r.dir), { passed: false, lines: ['.factory/run/pr.md doesn\'t exist yet.'] });
  r.write('tests/ListTests.cs', 'class ListTests\n{\n    [Fact]\n    public void AddsAList() { }\n}\n');
  r.write('.factory/run/pr.md', '## Scenarios\n\n- Adds: `AddsAList`.\n- Renames: `RenamesAList`.\n');
  assert.deepEqual(checkScenarios(r.dir), { passed: false, lines: ['`RenamesAList` on Scenarios line 2 isn\'t a test method.'] });
  r.write('.factory/run/pr.md', '## Scenarios\n\n- Adds: `AddsAList`.\n');
  assert.deepEqual(checkScenarios(r.dir), { passed: true, lines: ['Every Scenarios line cites a test method that exists.'] });
});

test('the script fails closed without an absolute FACTORY_REPO', () => {
  const script = fileURLToPath(new URL('../pr-scenarios.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { PATH: process.env.PATH, FACTORY_REPO: 'relative' } });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /FACTORY_REPO must be the absolute path/);
});
