import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXED_PATH, GIT_SUBCOMMANDS, IMPLEMENTER_ALLOWED_TOOLS, NO_ARGUMENTS, VERBS, launcherScript, writeLauncher } from '../factory-launcher.mjs';
import { parseAllowedTools } from '../run-agent.mjs';

const SHA = 'b'.repeat(40);
// Stands in for dotnet.mjs and pr-lines.mjs: prints what it was started with.
const RECORDER = `console.log(JSON.stringify({ script: process.argv[1], args: process.argv.slice(2), cwd: process.cwd(), env: process.env }));\n`;

function setUp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-launcher-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const [ciDir, repo, binDir, planted] = ['ci', 'repo', 'bin', 'planted'].map(name => path.join(root, name));
  for (const dir of [ciDir, repo, planted, path.join(repo, 'src')]) fs.mkdirSync(dir);
  for (const script of new Set(Object.values(VERBS))) fs.writeFileSync(path.join(ciDir, script), RECORDER);
  // A node the agent planted earlier on its PATH: the launcher must not run it.
  fs.writeFileSync(path.join(planted, 'node'), `#!/bin/sh\ntouch '${path.join(root, 'planted-ran')}'\n`, { mode: 0o755 });
  const launcher = writeLauncher(binDir, { node: process.execPath, ciDir, repo, baseSha: SHA, issue: '35', home: '/home/runner' });
  const factory = (args, { cwd = path.join(repo, 'src') } = {}) => spawnSync(launcher, args, {
    encoding: 'utf8', cwd,
    env: { PATH: `${planted}:${binDir}:/usr/bin:/bin`, CLAUDE_CODE_OAUTH_TOKEN: 'secret', FACTORY_REPO: '/elsewhere', FACTORY_BASE_SHA: 'c'.repeat(40), CI: '' },
  });
  return { root, ciDir, repo, launcher, factory };
}

test('each verb runs its script with the fixed node, environment and folder, whatever the agent set', t => {
  const s = setUp(t);
  for (const [verb, script] of Object.entries(VERBS)) {
    const bare = NO_ARGUMENTS.includes(verb);
    const args = bare ? [verb] : [verb, 'Product.Tests'];
    const result = s.factory(args);
    assert.equal(result.status, 0, result.stderr);
    const seen = JSON.parse(result.stdout);
    assert.equal(seen.script, path.join(s.ciDir, script));
    assert.deepEqual(seen.args, bare ? [] : args, 'lines and scenarios take no arguments, so pass none on');
    assert.equal(seen.cwd, s.repo);
    assert.deepEqual(seen.env, {
      PATH: FIXED_PATH, HOME: '/home/runner', CI: 'true', FACTORY_REPO: s.repo, FACTORY_BASE_SHA: SHA, FACTORY_ISSUE: '35',
    });
  }
  assert.equal(fs.existsSync(path.join(s.root, 'planted-ran')), false, 'the planted node never ran');
});

test('arguments pass through as they are, never evaluated', t => {
  const s = setUp(t);
  const tricky = ['format', 'a b.cs', `$(touch ${path.join(s.root, 'pwned')})`, '; rm -rf x', '`id`', '*'];
  const seen = JSON.parse(s.factory(tricky).stdout);
  assert.deepEqual(seen.args, tricky);
  assert.equal(fs.existsSync(path.join(s.root, 'pwned')), false);
});

test('no verb, an unknown verb or arguments after lines or scenarios print the usage and exit 2', t => {
  const s = setUp(t);
  for (const args of [[], ['dotnet'], ['Build'], ['lines', '--all'], ['scenarios', 'x']]) {
    const result = s.factory(args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /Usage: factory build\|test\|format\|ef-migration\|lines\|scenarios/);
    assert.equal(result.stdout, '');
  }
});

test('a value that would need quoting in the script is refused', () => {
  const good = { node: '/usr/bin/node', ciDir: '/h/ci', repo: '/w/repo', baseSha: SHA, issue: '35', home: '/home/runner' };
  assert.doesNotThrow(() => launcherScript(good));
  const bad = [
    { repo: "/w/it's" }, { repo: '/w/a b' }, { repo: '/w/a\nb' }, { repo: 'relative' }, { repo: '/w/$(id)' },
    { node: '/usr/bin/node;id' }, { baseSha: 'HEAD' }, { issue: '35; id' }, { home: undefined },
  ];
  for (const change of bad) assert.throws(() => launcherScript({ ...good, ...change }), /must match/, JSON.stringify(change));
});

test('a bin folder inside the checkout is refused', t => {
  const s = setUp(t);
  for (const dir of [s.repo, path.join(s.repo, '.factory', 'bin')]) {
    assert.throws(() => writeLauncher(dir, { node: process.execPath, repo: s.repo, baseSha: SHA, issue: '35', home: '/h' }), /inside the checkout/);
  }
});

test('the launcher is executable and not writable, and an existing one is never replaced', t => {
  const s = setUp(t);
  assert.equal(fs.statSync(s.launcher).mode & 0o777, 0o555);
  assert.throws(() => writeLauncher(path.dirname(s.launcher), { node: process.execPath, repo: s.repo, baseSha: SHA, issue: '35', home: '/h' }), /EEXIST/);
});

const prompt = fs.readFileSync(fileURLToPath(new URL('../../prompts/implementer.md', import.meta.url)), 'utf8');

test('the allow rules are what the prompt says the implementer may run, and run-agent accepts them', () => {
  assert.deepEqual(parseAllowedTools(IMPLEMENTER_ALLOWED_TOOLS.join('\n')), IMPLEMENTER_ALLOWED_TOOLS);
  const gitList = /use git locally \(([^)]*)\)/.exec(prompt)[1];
  const named = [...gitList.matchAll(/`([a-z]+)[^`]*`/g)].map(match => match[1]);
  assert.deepEqual(named, [...GIT_SUBCOMMANDS, 'checkout']);
  assert.match(prompt, /delete them with `rm`/);
  assert.ok(IMPLEMENTER_ALLOWED_TOOLS.includes('Bash(factory *)'));
});

test('the implementer prompt names exactly the launcher\'s verbs', () => {
  const named = new Set([...prompt.matchAll(/`factory ([a-z-]+)/g)].map(match => match[1]));
  assert.deepEqual([...named].sort(), Object.keys(VERBS).sort());
});
