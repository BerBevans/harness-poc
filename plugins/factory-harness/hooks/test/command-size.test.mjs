// The size cap on Bash and PowerShell commands, and the guard's time on the longest commands it
// reads: the hook's timeout blocks the call, so a slow guard would deny without saying why.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, fakeContext, powershell } from './helpers.mjs';
import { createContext, evaluate, MAX_COMMAND_BYTES } from '../guard.mjs';

const padded = (bytes, prefix = 'echo ') => prefix + 'a'.repeat(bytes - prefix.length);

test('a command at the size limit is read by the rules', () => {
  assert.equal(evaluate(bash(padded(MAX_COMMAND_BYTES)), fakeContext()), null);
  assert.match(evaluate(bash(padded(MAX_COMMAND_BYTES, 'git push -f ')), fakeContext()), /force/i);
});

test('a command one byte over the limit is denied with a rewrite hint', () => {
  const reason = evaluate(bash(padded(MAX_COMMAND_BYTES + 1)), fakeContext());
  assert.match(reason, /longer than the guard checks \(32 KB\)/);
  assert.match(reason, /Write the script to a file/);
  assert.match(reason, /Stop and tell the user/);
});

test('PowerShell commands have the same limit, checked before the PowerShell tool is denied', () => {
  assert.match(evaluate(powershell(padded(MAX_COMMAND_BYTES, 'Write-Host ')), fakeContext()), /the PowerShell tool/);
  assert.match(evaluate(powershell(padded(MAX_COMMAND_BYTES + 1, 'Write-Host ')), fakeContext()), /longer than the guard checks/);
});

test('the limit counts bytes, not characters', () => {
  const command = 'echo ' + 'é'.repeat(MAX_COMMAND_BYTES / 2);
  assert.ok(command.length < MAX_COMMAND_BYTES);
  assert.match(evaluate(bash(command), fakeContext()), /longer than the guard checks/);
});

// Shapes that were quadratic before: a run of wrappers or arguments took 7-16 s at this size, and a
// long `rm a.cs a.cs ...` about 70 s (the suppressions rule scanned the command once per target).
// The real context resolves every path on disk, so its cost is measured too.
test('too many copy folders or paths to check fail closed, quickly', () => {
  const start = performance.now();
  // More than 8 folders a command could copy into fail closed; the same one named again counts once.
  const folders = n => 'cp' + Array.from({ length: n }, (_, i) => ` -tx${i}`).join('') + ' a';
  assert.doesNotThrow(() => evaluate(bash(folders(8)), fakeContext()));
  assert.throws(() => evaluate(bash(folders(9)), fakeContext()), /more than 8 folders it could copy into/);
  assert.doesNotThrow(() => evaluate(bash('cp' + ' -tx'.repeat(9) + ' a'), fakeContext()));
  // Many distinct paths to check fail closed too, quickly, in one cp or across several.
  let names = 'cp';
  for (let i = 0; names.length < MAX_COMMAND_BYTES - 20; i++) names += ` x${i}`;
  const manyStart = performance.now();
  assert.throws(() => evaluate({ ...bash(names.slice(0, -20) + ' -tx -ty -tz'), cwd: process.cwd() }, createContext({})), /more than 16384 paths to check/);
  const several = Array.from({ length: 5 }, (_, k) => 'cp ' + Array.from({ length: 1850 }, (_, i) => i.toString(36)).join(' ') + ['a', 'b', 'c', 'd', 'e', 'f'].map(f => ` -t${k}${f}`).join('') + ';').join(' ');
  assert.ok(Buffer.byteLength(several) <= MAX_COMMAND_BYTES);
  // One cp with eight folders of the shortest names.
  // Upper case, leaving out CMD (the windows-programs rule ignores case), so no name is a program
  // another rule denies first.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const short = [...alphabet, ...[...alphabet].flatMap(a => [...alphabet].map(b => a + b)), ...[...alphabet].flatMap(a => [...alphabet].flatMap(b => [...alphabet].map(c => a + b + c)))].filter(n => n !== 'CMD');
  let one = 'cp';
  for (const n of short) { if (`${one} ${n} -t1 -t2 -t3 -t4 -t5 -t6`.length > MAX_COMMAND_BYTES) break; one += ` ${n}`; }
  assert.throws(() => evaluate({ ...bash(one + ' -t1 -t2 -t3 -t4 -t5 -t6'), cwd: process.cwd() }, createContext({})), /more than 16384 paths to check/);
  assert.throws(() => evaluate({ ...bash(several), cwd: process.cwd() }, createContext({})), /more than 16384 paths to check/);
  assert.ok(performance.now() - manyStart < 4000);
  assert.ok(performance.now() - start < 4000);
});

test('the longest commands the guard reads finish well inside the hook timeout', () => {
  const fill = (prefix, unit, suffix = '') =>
    prefix + unit.repeat(Math.floor((MAX_COMMAND_BYTES - prefix.length - suffix.length) / unit.length)) + suffix;
  let distinct = 'rm';
  for (let i = 0; distinct.length < MAX_COMMAND_BYTES - 10; i++) distinct += ` x${i}`;
  const shapes = [
    fill('', 'nohup ', 'rm x'), fill('', 'sudo -u x ', 'rm x'), fill('rm', ' x'), fill('rm', ' a.cs'),
    fill('rm', ' a.csproj'), distinct, fill('echo', ' word'), fill('env', ' -S x'), fill('echo', ' sh -c'),
    fill('echo', " 'a'"), fill('echo', ' $(a)'), fill('rm', ' $(a)'), fill('rm {', '-'), fill('rm {', 'a,'), fill('rm', ' {a,b}'),
    fill('', 'command ', 'echo x'), fill('', 'command -p ', 'echo x'), fill('', 'command ', 'claude -p go'),
    fill('', 'env -u x ', 'claude -p go'),
    // Later bare words behind a program that isn't a listed wrapper.
    fill('ionice', ' rm'), fill('x', ' printenv'), fill('x', ' env -u'), fill('x', ' claude'), fill('x', ' rm a.cs'),
    fill('x', ' ~/c/claude/versions/1'), fill('x', ' /bin/rm'),
    fill('find .', " -exec rm x ';'"), fill('x', ' ;'),
    // Each source into the last argument as a folder, and many -t folders.
    fill('cp', ' x'), fill('mv', ' x'), fill('ln', ' x'), fill('cp', ' x', ' -tx -ty'), fill('cp x', ' -v'),
    distinct.replace(/^rm/, 'cp'),
  ];
  for (const [name, context] of [['fake', fakeContext()], ['real', createContext({})]]) {
    for (const command of shapes) {
      assert.ok(Buffer.byteLength(command) <= MAX_COMMAND_BYTES);
      const start = performance.now();
      evaluate({ ...bash(command), cwd: process.cwd() }, context);
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 4000, `${name} context: ${command.slice(0, 20)}... took ${elapsed.toFixed(0)} ms`);
    }
  }
});
