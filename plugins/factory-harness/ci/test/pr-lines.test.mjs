import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { changedFiles, report, splitDiff } from '../pr-lines.mjs';
import { evaluate } from '../pr-size.mjs';

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-lines-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  const commit = message => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  return { dir, git, write, commit };
}

const lines = count => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
const total = files => Number(/^(\d+) changed line/.exec(report(files)[0])[1]);

test('committed, uncommitted and untracked work all count, and ignored files don\'t', t => {
  const r = repo(t);
  r.write('src/A.cs', lines(10));
  r.write('.gitignore', 'bin/\n');
  const base = r.commit('base');
  r.write('src/A.cs', lines(12));
  r.commit('two more lines');
  r.write('src/A.cs', lines(13));
  r.write('src/B.cs', 'one\n\ntwo\n');
  r.write('bin/out.txt', lines(50));
  const files = changedFiles(r.dir, base);
  assert.deepEqual(files.map(file => file.filename).sort(), ['src/A.cs', 'src/B.cs']);
  assert.equal(total(files), 3 + 2, 'three lines added to A, two non-blank lines in B');
  assert.equal(r.git('diff', '--cached', '--name-only'), '', 'the index is untouched');
});

test('reindenting, blank lines and generated files don\'t count, as in the size check', t => {
  const r = repo(t);
  r.write('src/A.cs', 'class A\n{\nint x;\nint y;\n}\n');
  const base = r.commit('base');
  r.write('src/A.cs', 'class A\n{\n    int x;\n\n    int y;\n}\n');
  r.write('src/packages.lock.json', lines(40));
  r.write('src/Migrations/20261201_Add.Designer.cs', lines(40));
  r.write('src/Migrations/20261201_Add.cs', lines(4));
  const files = changedFiles(r.dir, base);
  assert.equal(total(files), 4);
  assert.match(report(files)[0], /leaving out 2 generated files/);
});

test('the issue\'s spec copy is left out by its path; another issue\'s is not', t => {
  const r = repo(t);
  r.write('README.md', 'x\n');
  const base = r.commit('base');
  r.write('docs/specs/35-task-lists.md', lines(30));
  r.write('docs/specs/36-other.md', lines(7));
  const files = changedFiles(r.dir, base);
  assert.equal(Number(/^(\d+)/.exec(report(files, '35')[0])[1]), 7);
  assert.match(report(files, '35')[0], /leaving out the spec copy/);
  assert.equal(total(files), 37, 'without an issue nothing is left out');
});

test('a moved base doesn\'t count other people\'s changes: the diff starts where the branch left it', t => {
  const r = repo(t);
  r.write('src/A.cs', lines(5));
  const start = r.commit('start');
  r.git('checkout', '-q', '-b', 'main-later');
  r.write('src/Other.cs', lines(100));
  const movedBase = r.commit('someone else\'s work');
  r.git('checkout', '-q', start);
  r.write('src/A.cs', lines(6));
  r.commit('mine');
  assert.equal(total(changedFiles(r.dir, movedBase)), 1);
});

test('deletions and renames count as GitHub shows them, and binary files count nothing', t => {
  const r = repo(t);
  r.write('src/Gone.cs', lines(4));
  r.write('src/Old.cs', lines(20));
  const base = r.commit('base');
  fs.rmSync(path.join(r.dir, 'src/Gone.cs'));
  fs.renameSync(path.join(r.dir, 'src/Old.cs'), path.join(r.dir, 'src/New.cs'));
  fs.appendFileSync(path.join(r.dir, 'src/New.cs'), 'line 21\n');
  r.commit('delete and rename');
  r.write('logo.png', Buffer.from([0x89, 0x50, 0x00, 0x01, 0x0a]));
  const files = changedFiles(r.dir, base);
  assert.deepEqual(Object.fromEntries(files.map(file => [file.filename, file.patch === '' ? 0 : 'patch'])),
    { 'src/Gone.cs': 'patch', 'src/New.cs': 'patch', 'logo.png': 0 });
  assert.equal(total(files), 4 + 1);
});

test('the local count is the size check\'s count of the same files', t => {
  const r = repo(t);
  r.write('src/A.cs', lines(30));
  const base = r.commit('base');
  r.write('src/A.cs', lines(30).replace('line 3\n', 'line three\n').replace('line 20\n', '    line 20\n') + 'extra\n');
  r.write('src/B.cs', lines(8));
  const files = changedFiles(r.dir, base);
  const check = evaluate({ author: { id: 1, login: 'agent' }, files, changedFileCount: files.length, exemptUserIds: [] });
  assert.equal(Number(/(\d+) changed lines/.exec(check.lines[0])[1]), total(files));
});

test('splitDiff keeps each file\'s hunks from the first @@, and a mode change has no patch', () => {
  const text = [
    'diff --git a/x.sh b/x.sh', 'old mode 100644', 'new mode 100755',
    'diff --git a/y.cs b/y.cs', 'index 1..2 100644', '--- a/y.cs', '+++ b/y.cs', '@@ -1 +1 @@', '-a', '+b', '',
  ].join('\n');
  assert.deepEqual(splitDiff(text), [{ filename: 'x.sh', patch: '' }, { filename: 'y.cs', patch: '@@ -1 +1 @@\n-a\n+b' }]);
});

test('the base must be a full commit SHA', t => {
  const r = repo(t);
  r.write('a', 'a\n');
  r.commit('base');
  for (const sha of [undefined, '', 'HEAD', 'main']) assert.throws(() => changedFiles(r.dir, sha), /full commit SHA/, String(sha));
});
