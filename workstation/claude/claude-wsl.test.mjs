// Run with: node --test "workstation/claude/*.test.mjs"
// The launcher must start Claude only inside a git repository under ~/src, resolving symlinks.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('./claude-wsl', import.meta.url));

const homes = [];
after(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

// A home folder with a fake claude that echoes its arguments, and repositories under src.
// src/worktree has a .git file, as a worktree or submodule does.
function makeHome({ srcIsRepo = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'claude-wsl-'));
  homes.push(home);
  for (const dir of ['.local/bin', 'src/repo/.git/hooks', 'src/repo/sub', 'src/plain', 'src/worktree', 'outside']) mkdirSync(join(home, dir), { recursive: true });
  writeFileSync(join(home, 'src/worktree/.git'), 'gitdir: ../repo/.git\n');
  if (srcIsRepo) mkdirSync(join(home, 'src/.git'));
  symlinkSync(home, join(home, 'src/link-to-home'));
  const fake = join(home, '.local/bin/claude');
  writeFileSync(fake, '#!/bin/sh\necho "ran $*"\n');
  chmodSync(fake, 0o755);
  return home;
}

const run = (home, cwd, args = []) =>
  spawnSync(launcher, args, { cwd: join(home, cwd), env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });

const home = makeHome();

for (const cwd of ['src/repo', 'src/repo/sub', 'src/worktree']) {
  test(`starts Claude with its arguments in ${cwd}`, () => {
    const result = run(home, cwd, ['--version', 'two words']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'ran --version two words\n');
  });
}

const refused = [
  ['the home folder', home, '.'],
  ['src itself', home, 'src'],
  ['a folder under src that is not a repository', home, 'src/plain'],
  ['a symlink under src that resolves to home', home, 'src/link-to-home'],
  ['a .git folder inside a repository', home, 'src/repo/.git/hooks'],
  ['a folder outside src', home, 'outside'],
  ['a plain folder when src itself is a repository', makeHome({ srcIsRepo: true }), 'src/plain'],
];

for (const [name, root, cwd] of refused) {
  test(`refuses ${name}`, () => {
    const result = run(root, cwd);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '', 'Claude must not start');
    assert.match(result.stderr, /refusing to start .*claude-admin/s);
  });
}

// Telemetry. The fake claude prints its environment, so these see exactly what Claude would get.
const SECRET = 'c2VjcmV0LXRva2Vu';
const VALID = `OTLP_ENDPOINT=https://otlp.example/otlp\nOTLP_HEADERS=Authorization=Basic%20${SECRET}%3D%3D\n`;

function launch({ file, args = [], env = {} } = {}) {
  const root = makeHome();
  writeFileSync(join(root, '.local/bin/claude'), '#!/bin/sh\necho "args $*"\nenv\n');
  if (file !== undefined) {
    mkdirSync(join(root, '.config/claude-telemetry'), { recursive: true });
    writeFileSync(join(root, '.config/claude-telemetry/otlp.env'), file);
  }
  const result = spawnSync(launcher, args, { cwd: join(root, 'src/repo'), env: { HOME: root, PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });
  const lines = result.stdout.split('\n');
  const telemetry = Object.fromEntries(lines.filter(line => /^(OTEL_|BETA_|ENABLE_|CLAUDE_CODE_)/.test(line))
    .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  return { ...result, claudeArgs: lines[0], telemetry };
}

const expectedTelemetry = {
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_METRICS_EXPORTER: 'otlp',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_TRACES_EXPORTER: 'none',
  OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'cumulative',
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otlp.example/otlp',
  OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Basic ${SECRET}==`,
  OTEL_METRICS_INCLUDE_REPOSITORY: 'true',
  OTEL_RESOURCE_ATTRIBUTES: 'claude.origin=wsl',
  OTEL_LOG_USER_PROMPTS: '0',
  OTEL_LOG_TOOL_DETAILS: '0',
  OTEL_LOG_TOOL_CONTENT: '0',
  OTEL_LOG_ASSISTANT_RESPONSES: '0',
  OTEL_LOG_RAW_API_BODIES: '0',
};

test('sends metrics and events as wsl, content off, whatever the shell had set', () => {
  const env = { OTEL_LOG_USER_PROMPTS: '1', OTEL_TRACES_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'https://elsewhere.example', BETA_TRACING_ENDPOINT: 'https://elsewhere.example', ENABLE_BETA_TRACING_DETAILED: '1' };
  const result = launch({ file: VALID, env });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.telemetry, expectedTelemetry);
});

test('reads a file with Windows line endings, no final newline and a literal space', () => {
  const result = launch({ file: `OTLP_ENDPOINT=https://otlp.example/otlp\r\nOTLP_HEADERS=Authorization=Basic ${SECRET}==` });
  assert.deepEqual(result.telemetry, expectedTelemetry);
});

for (const args of [['--practice', 'small-prompts'], ['--practice=small-prompts']]) {
  test(`adds the label from ${args.join(' ')} and keeps it from Claude`, () => {
    const result = launch({ file: VALID, args: [...args, '--add-dir', '../x'] });
    assert.equal(result.claudeArgs, 'args --add-dir ../x');
    assert.equal(result.telemetry.OTEL_RESOURCE_ATTRIBUTES, 'claude.origin=wsl,claude.practice=small-prompts');
  });
}

for (const args of [['--practice'], ['--practice', ''], ['--practice', '--resume'], ['--practice', 'two words'], ['--practice=a,claude.origin=factory']]) {
  test(`refuses the label in ${JSON.stringify(args)}`, () => {
    const result = launch({ file: VALID, args });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '', 'Claude must not start');
    assert.match(result.stderr, /--practice needs a label/);
  });
}

const broken = [
  ['a missing file', undefined],
  ['an empty file', ''],
  ['no headers', 'OTLP_ENDPOINT=https://otlp.example/otlp\n'],
  ['a bare token', `OTLP_ENDPOINT=https://otlp.example/otlp\nOTLP_HEADERS=${SECRET}\n`],
  ['a plain http endpoint', VALID.replace('https:', 'http:')],
];
for (const [name, file] of broken) {
  test(`starts with a warning and telemetry off given ${name}`, () => {
    const result = launch({ file, args: ['--resume'], env: { OTEL_METRICS_EXPORTER: 'otlp' } });
    assert.equal(result.status, 0);
    assert.equal(result.claudeArgs, 'args --resume');
    assert.deepEqual(result.telemetry, { CLAUDE_CODE_ENABLE_TELEMETRY: '0' });
    assert.match(result.stderr, /telemetry is OFF/);
    assert.ok(!result.stderr.includes(SECRET), 'the warning must not repeat the token');
  });
}
