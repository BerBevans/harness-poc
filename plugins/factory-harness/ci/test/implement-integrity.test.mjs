import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitStateHash, runningBuildContainers, verify } from '../implement-integrity.mjs';

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-integrity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync('git', ['-C', dir, 'init', '-q'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return dir;
}

const noContainers = () => ({ status: 0, stdout: '' });

test('any change to the watched parts of .git changes the hash', t => {
  const changes = [
    ['the config', dir => fs.appendFileSync(path.join(dir, '.git/config'), '[core]\n\tpager = x\n')],
    ['a new hook', dir => fs.writeFileSync(path.join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\n')],
    ['a hook made executable', dir => fs.chmodSync(path.join(dir, '.git/hooks/pre-commit.sample'), 0o755)],
    ['grafts', dir => fs.writeFileSync(path.join(dir, '.git/info/grafts'), 'x\n')],
    ['info attributes', dir => fs.writeFileSync(path.join(dir, '.git/info/attributes'), '* filter=x\n')],
    ['a shallow list', dir => fs.writeFileSync(path.join(dir, '.git/shallow'), 'x\n')],
    ['alternates', dir => fs.writeFileSync(path.join(dir, '.git/objects/info/alternates'), '/elsewhere\n')],
    ['a worktree config', dir => fs.writeFileSync(path.join(dir, '.git/config.worktree'), '[core]\n')],
    ['hooks replaced by a symlink', dir => { fs.rmSync(path.join(dir, '.git/hooks'), { recursive: true }); fs.symlinkSync('/tmp', path.join(dir, '.git/hooks')); }],
  ];
  for (const [name, change] of changes) {
    const dir = repo(t);
    fs.chmodSync(path.join(dir, '.git/hooks/pre-commit.sample'), 0o644);
    const before = gitStateHash(dir);
    assert.equal(gitStateHash(dir), before, 'the hash is stable');
    change(dir);
    assert.notEqual(gitStateHash(dir), before, name);
    assert.deepEqual(verify({ repo: dir, before, run: noContainers }),
      ['the checkout\'s git config, hooks, info, shallow list or alternates changed during the run'], name);
  }
});

test('pointing a symlinked hooks folder somewhere else changes the hash', t => {
  const dir = repo(t);
  fs.rmSync(path.join(dir, '.git/hooks'), { recursive: true });
  fs.symlinkSync('/tmp', path.join(dir, '.git/hooks'));
  const before = gitStateHash(dir);
  fs.unlinkSync(path.join(dir, '.git/hooks'));
  fs.symlinkSync('/var', path.join(dir, '.git/hooks'));
  assert.notEqual(gitStateHash(dir), before);
});

test('a .git replaced by a symlink to an identical copy changes the hash', t => {
  const dir = repo(t);
  const before = gitStateHash(dir);
  fs.renameSync(path.join(dir, '.git'), path.join(dir, 'real-git'));
  fs.symlinkSync(path.join(dir, 'real-git'), path.join(dir, '.git'));
  assert.notEqual(gitStateHash(dir), before);
});

// In CI a missing Docker must fail this test, never skip it, as for the isolation test.
const BUSYBOX = 'busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';

test('a real running build container is found by name', t => {
  const available = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
  if (!available && process.env.CI) assert.fail('Docker is required in CI: the container check must be proved.');
  if (!available) return t.skip('Docker isn\'t running.');
  const dir = repo(t);
  const before = gitStateHash(dir);
  const name = `factory-dotnet-integrity-test-${process.pid}`;
  const started = spawnSync('docker', ['run', '--detach', '--rm', '--name', name, BUSYBOX, 'sleep', '60'], { encoding: 'utf8' });
  assert.equal(started.status, 0, started.stderr);
  t.after(() => spawnSync('docker', ['rm', '--force', name], { stdio: 'ignore' }));
  // Other test files run in parallel and start their own build containers, so look for this one by id.
  const found = id => runningBuildContainers().some(short => id.startsWith(short));
  assert.ok(found(started.stdout.trim()), 'the build container wasn\'t found');
  assert.match(verify({ repo: dir, before }).join('\n'), /build container\(s\) were still running/);
  const other = spawnSync('docker', ['run', '--detach', '--rm', '--name', `not-factory-dotnet-${process.pid}`, BUSYBOX, 'sleep', '60'], { encoding: 'utf8' });
  assert.equal(other.status, 0, other.stderr);
  t.after(() => spawnSync('docker', ['rm', '--force', `not-factory-dotnet-${process.pid}`], { stdio: 'ignore' }));
  assert.ok(!found(other.stdout.trim()), 'a name that only contains the prefix doesn\'t count');
});

test('commits, the index and refs don\'t count as changes', t => {
  const dir = repo(t);
  const before = gitStateHash(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  const git = (...args) => assert.equal(spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).status, 0);
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'a');
  assert.deepEqual(verify({ repo: dir, before, run: noContainers }), []);
});

test('a running build container fails the check, and docker failing is an error, not a pass', t => {
  const dir = repo(t);
  const before = gitStateHash(dir);
  let asked;
  const running = (command, args) => { asked = [command, ...args]; return { status: 0, stdout: 'abc123\n' }; };
  assert.deepEqual(verify({ repo: dir, before, run: running }), ['1 build container(s) were still running']);
  assert.deepEqual(asked, ['docker', 'ps', '--quiet', '--filter', 'name=^factory-dotnet-']);
  assert.throws(() => verify({ repo: dir, before, run: () => ({ status: 1, stderr: 'no daemon' }) }), /docker ps failed: no daemon/);
  assert.throws(() => verify({ repo: dir, before: '', run: noContainers }), /GIT_STATE_BEFORE/);
});
