import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_FILES, addedLines, changedLines, fetchChangedFiles, touchedPaths } from '../lib/compare-diff.mjs';

test('added lines are numbered on the new side, across hunks, ignoring removed lines', () => {
  const patch = [
    '@@ -1,3 +1,4 @@', ' using System;', '+using System.Linq;', ' ', ' namespace App;',
    '@@ -10,4 +11,4 @@ class A', '     int X()', '-        => 1;', '+        => 2;', '     }',
    '\\ No newline at end of file',
  ].join('\n');
  assert.deepEqual([...addedLines(patch)], [2, 12]);
  assert.deepEqual([...addedLines('@@ -0,0 +1,2 @@\n+a\n+b')], [1, 2]);
});

test('a removed or purely renamed file adds nothing, and a changed file without a patch is reported as missing', () => {
  const { lines, missing } = changedLines([
    { filename: 'src/A.cs', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
    { filename: 'src/Gone.cs', status: 'removed' },
    { filename: 'src/Huge.cs', status: 'modified', additions: 900 },
    { filename: 'src/Moved.cs', previous_filename: 'src/Old.cs', status: 'renamed', additions: 0 },
  ]);
  assert.deepEqual([...lines.keys()], ['src/A.cs']);
  assert.deepEqual([...missing], ['src/Huge.cs']);
});

test('a renamed file is touched under both names', () => {
  assert.deepEqual([...touchedPaths([{ filename: 'src/New.cs', previous_filename: 'src/Old.cs' }, { filename: 'src/A.cs' }])],
    ['src/New.cs', 'src/Old.cs', 'src/A.cs']);
});

const fetchReturning = body => async () => ({ ok: true, status: 200, json: async () => body });
const api = body => ({ apiUrl: 'https://api.test', repository: 'o/r', token: 't', base: 'b', head: 'h', fetchImpl: fetchReturning(body) });

test('a comparison is trusted only when the base is an ancestor and the file list is complete', async () => {
  assert.deepEqual(await fetchChangedFiles(api({ status: 'ahead', files: [{ filename: 'a' }] })), [{ filename: 'a' }]);
  assert.deepEqual(await fetchChangedFiles(api({ status: 'identical' })), []);
  await assert.rejects(fetchChangedFiles(api({ status: 'diverged', files: [] })), /b isn't an ancestor of h \(GitHub says "diverged"\)/);
  const many = Array.from({ length: MAX_FILES }, (_, i) => ({ filename: `f${i}` }));
  await assert.rejects(fetchChangedFiles(api({ status: 'ahead', files: many })), /GitHub lists at most 300/);
});
