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
test('too many env -S strings, copy folders or paths to check fail closed, quickly', () => {
  const chain = n => 'env -S env '.repeat(n) + 'true';
  assert.equal(evaluate(bash(chain(32)), fakeContext()), null);
  assert.throws(() => evaluate(bash(chain(33)), fakeContext()), /chains more than 32 env -S strings/);
  const start = performance.now();
  const long = "x env -S '" + 'env -S '.repeat(4600) + "env' ';'";
  assert.ok(Buffer.byteLength(long) <= MAX_COMMAND_BYTES);
  assert.throws(() => evaluate({ ...bash(long), cwd: process.cwd() }, createContext({})), /env -S strings/);
  // Many -S options inside one -S string count too.
  assert.throws(() => evaluate({ ...bash("env -S '" + '-S-i '.repeat(6500) + "true'"), cwd: process.cwd() }, createContext({})), /env -S strings/);
  assert.doesNotThrow(() => evaluate(bash("env -S '" + '-S-i '.repeat(31) + "true'"), fakeContext()));
  assert.throws(() => evaluate(bash('env' + ' -S -S'.repeat(5000)), fakeContext()), /env -S strings/);
  assert.throws(() => evaluate(bash("env -S '" + '-S-i '.repeat(32) + "true'"), fakeContext()), /env -S strings/);
  // Behind a program that isn't a listed wrapper, each -S after an env is read, from the same budget.
  assert.throws(() => evaluate(bash('x env' + ' -S x'.repeat(33)), fakeContext()), /env -S strings/);
  assert.throws(() => evaluate(bash('x' + ' env -S rm'.repeat(33)), fakeContext()), /env -S strings/);
  assert.throws(() => evaluate(bash("env -S 'rm -f' ".repeat(34)), fakeContext()), /env -S strings/);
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
  // One cp with eight folders of the shortest names, bare and inside bash -c.
  // Upper case, leaving out CMD (the windows-programs rule ignores case), so no name is a program
  // another rule denies first.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const short = [...alphabet, ...[...alphabet].flatMap(a => [...alphabet].map(b => a + b)), ...[...alphabet].flatMap(a => [...alphabet].flatMap(b => [...alphabet].map(c => a + b + c)))].filter(n => n !== 'CMD');
  for (const wrap of [c => c, c => `bash -c '${c}'`]) {
    let one = 'cp';
    for (const n of short) { if (wrap(`${one} ${n} -t1 -t2 -t3 -t4 -t5 -t6`).length > MAX_COMMAND_BYTES) break; one += ` ${n}`; }
    assert.throws(() => evaluate({ ...bash(wrap(one + ' -t1 -t2 -t3 -t4 -t5 -t6')), cwd: process.cwd() }, createContext({})), /more than 16384 paths to check/);
  }
  assert.throws(() => evaluate({ ...bash(several), cwd: process.cwd() }, createContext({})), /more than 16384 paths to check/);
  assert.ok(performance.now() - manyStart < 4000);
  // watch's joined line holds the next watch, so a run of them nests past the depth limit.
  assert.throws(() => evaluate(bash('watch' + ' watch'.repeat(5000)), fakeContext()), /nests commands more than 4 deep/);
  // Nested -S strings behind an unlisted program share the budget, so the deepest under 32 KB
  // fails closed at once instead of growing 4x a level.
  const envQuote = s => "'" + s.split('\\').join('\\\\').split("'").join("\\'") + "'";
  const bashQuote = s => "'" + s.split("'").join("'\\''") + "'";
  let level = 'true', nested = '';
  for (;;) {
    const next = 'x env -S ' + bashQuote('-S' + level) + " ';'";
    if (Buffer.byteLength(next) > MAX_COMMAND_BYTES) break;
    nested = next;
    level = 'x env -S -S' + envQuote(level) + ' ;';
  }
  const nestedStart = performance.now();
  assert.throws(() => evaluate({ ...bash(nested), cwd: process.cwd() }, createContext({})), /env -S strings/);
  assert.ok(performance.now() - nestedStart < 4000);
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
    // String runners: every -c value is a line of its own, and watch joins the rest.
    fill('su', ' -c x'), fill('x', ' su -c'), fill('su', ' --c x'), fill('find .', " -exec su -c x ';'"),
    fill('watch', ' -n'), fill('watch', " ';'"), fill('su', ' x'), fill('x', ' su x'),
    // Each source into the last argument as a folder, and many -t folders.
    fill('cp', ' x'), fill('mv', ' x'), fill('ln', ' x'), fill('cp', ' x', ' -tx -ty'), fill('cp x', ' -v'),
    distinct.replace(/^rm/, 'cp'),
    // su -c nested to the depth limit, the value apart and attached: a line reached through more
    // than one parent is read once.
    ...["su -c '", "su -c' "].map(open => {
      let line = fill('rm', ' a.cs').slice(0, MAX_COMMAND_BYTES - 200);
      for (let d = 0; d < 4; d++) line = open + line.split("'").join("'\\''") + "'";
      return line;
    }),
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
