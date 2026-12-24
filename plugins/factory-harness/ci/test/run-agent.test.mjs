import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  agentEnvironment,
  CLAUDE_CODE_VERSION, CONTENT_SWITCHES, GIT_SETTINGS, gitEnvironment, TELEMETRY_SWITCHES, agentArguments, decodeHeaders, deniedTools, initProblem, installClaudeCode, parseAllowedTools, parseEffort, parseMaxTurns, parseProductClaudeMd, productClaudeMd, changedInstructionFiles, PRODUCT_CLAUDE_MD_LIMIT, harnessVersion, resourceAttributes, runAgent, telemetryEnvironment, RUNNER_FILE_COMMANDS, withoutRunnerFileCommands,
} from '../run-agent.mjs';

const pluginDir = path.resolve('/h/plugins/factory-harness');
const init = (overrides = {}) => ({
  type: 'system', subtype: 'init', claude_code_version: '2.1.310',
  plugins: [{ name: 'factory-harness', path: pluginDir }, { name: 'other', path: 'builtin' }],
  ...overrides,
});
const success = { type: 'result', subtype: 'success', is_error: false, num_turns: 3, duration_ms: 4200 };

const tempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A fake Claude Code: writes FAKE_LINES, then exits with FAKE_EXIT, or hangs if FAKE_HANG is set.
const FAKE = `
for (const line of JSON.parse(process.env.FAKE_LINES)) process.stdout.write(line + '\\n');
if (process.env.FAKE_HANG) setInterval(() => {}, 1000);
else process.stdout.end(() => process.exit(Number(process.env.FAKE_EXIT ?? 0)));
`;

function runFake(t, lines, { exit = 0, hang = false } = {}) {
  const dir = tempDir(t);
  const fake = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(fake, FAKE);
  const transcriptFile = path.join(dir, 'transcript.jsonl');
  const env = { ...process.env, FAKE_LINES: JSON.stringify(lines.map(line => typeof line === 'string' ? line : JSON.stringify(line))), FAKE_EXIT: String(exit), ...(hang ? { FAKE_HANG: '1' } : {}) };
  return runAgent({ command: process.execPath, args: [fake], pluginDir, transcriptFile, env })
    .then(result => ({ ...result, transcript: fs.readFileSync(transcriptFile, 'utf8') }));
}

const fence = { maxTurns: 20, allowedTools: ['Read(./**)', 'Bash(git status *)'], deny: ['Read(//proc/**)'] };

test('the arguments load no settings files, load the plugin, stream JSON, fence the tools and never use --bare', () => {
  const args = agentArguments({ prompt: 'Do it', pluginDir, ...fence });
  assert.deepEqual(args, [
    '-p', 'Do it', '--setting-sources', '', '--plugin-dir', pluginDir, '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'dontAsk', '--max-turns', '20',
    '--allowedTools', 'Read(./**)', 'Bash(git status *)', '--disallowedTools', 'Read(//proc/**)',
  ]);
  assert.deepEqual(agentArguments({ prompt: 'p', pluginDir, model: 'haiku', ...fence }).slice(-2), ['--model', 'haiku']);
  assert.deepEqual(agentArguments({ prompt: 'p', pluginDir, model: 'opus', effort: 'high', ...fence }).slice(-4), ['--model', 'opus', '--effort', 'high']);
});

test('allow rules are read one per line, so a command rule keeps its spaces', () => {
  assert.deepEqual(parseAllowedTools('Read(./**)\n  Bash(dotnet test *)\r\n\n'), ['Read(./**)', 'Bash(dotnet test *)']);
});

test('an allow rule that grants a file tool or Bash everywhere is rejected', () => {
  for (const rule of ['Read', 'Bash', 'Write', 'Grep', 'Glob', 'Edit', 'Read(*)', 'Edit(**)', 'Read(//**)', 'Read(~/**)', 'Bash( * )',
    'Bash(:*)', 'Bash()', 'Read(**/*)', 'Read(/**/*)', 'Read(//**/*)', 'Read(/*/**)', 'Read(~)']) {
    assert.throws(() => parseAllowedTools(`Read(./**)\n${rule}`), /allows the tool everywhere/, rule);
  }
  assert.throws(() => parseAllowedTools(' \n'), /AGENT_ALLOWED_TOOLS is empty/);
});

test('rules that name a path or command are accepted', () => {
  const rules = ['Read(./**)', 'Edit(./.factory/run/**)', 'Bash(git status:*)', 'Bash(dotnet test *)', 'WebSearch'];
  assert.deepEqual(parseAllowedTools(rules.join('\n')), rules);
});

test('the runner\'s file commands are kept from the agent, and everything else passes', () => {
  const env = Object.fromEntries([...RUNNER_FILE_COMMANDS, 'GITHUB_REPOSITORY', 'RUNNER_TEMP'].map(name => [name, 'x']));
  assert.deepEqual(withoutRunnerFileCommands(env), { GITHUB_REPOSITORY: 'x', RUNNER_TEMP: 'x' });
});

test('the turn cap must be a positive whole number', () => {
  assert.equal(parseMaxTurns('60'), 60);
  for (const bad of ['', '0', '-3', '2.5', '20 turns', undefined]) assert.throws(() => parseMaxTurns(bad), /AGENT_MAX_TURNS/);
});

test('the deny list fences reads and edits away from secrets, the runner temp folder and the plugin', () => {
  const deny = deniedTools({ runnerTemp: '/home/runner/work/_temp', pluginDir: '/a/plugins/factory-harness' });
  for (const place of ['//proc/**', '//etc/**', '~/.ssh/**', '~/.gitconfig', '~/.claude/**',
    '//home/runner/work/_temp/**', '//a/plugins/factory-harness/**']) {
    assert.ok(deny.includes(`Read(${place})`), `Read(${place})`);
    assert.ok(deny.includes(`Edit(${place})`), `Edit(${place})`);
  }
  for (const place of ['./.git/**', './**/.git/**', './**/.git']) assert.ok(deny.includes(`Edit(${place})`), `Edit(${place})`);
});

test('the deny list refuses git\'s --output on the commands a role may run', () => {
  const deny = deniedTools({ runnerTemp: '/tmp', pluginDir: '/p' });
  for (const command of ['diff', 'log', 'show']) assert.ok(deny.includes(`Bash(git ${command} *--output*)`), command);
});

test('the deny list takes subagents away, under the tool\'s current and earlier names', () => {
  const deny = deniedTools({ runnerTemp: '/tmp', pluginDir: '/p' });
  for (const tool of ['Agent', 'Task']) assert.ok(deny.includes(tool), tool);
});

test('Claude Code is installed at the pinned version, once', t => {
  const toolDir = tempDir(t);
  const calls = [];
  const fakeNpm = args => {
    calls.push(args);
    fs.mkdirSync(path.join(toolDir, 'node_modules', '.bin'), { recursive: true });
    fs.writeFileSync(path.join(toolDir, 'node_modules', '.bin', 'claude'), '');
    return { status: 0 };
  };
  assert.equal(installClaudeCode(toolDir, fakeNpm), path.join(toolDir, 'node_modules', '.bin', 'claude'));
  installClaudeCode(toolDir, fakeNpm);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes(`@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`));
  assert.throws(() => installClaudeCode(tempDir(t), () => ({ status: 1, stderr: 'E404' })), /Installing Claude Code .* failed: E404/);
});

test('the init check needs the plugin loaded from the given folder, with no plugin errors', () => {
  assert.equal(initProblem(init(), pluginDir), null);
  assert.match(initProblem(init({ plugins: [{ name: 'other', path: 'builtin' }] }), pluginDir), /didn't load/);
  assert.match(initProblem(init({ plugins: undefined }), pluginDir), /didn't load/);
  assert.match(initProblem(init({ plugins: [{ name: 'factory-harness', path: '/repo/.claude/fake' }] }), pluginDir), /loaded from \/repo\/\.claude\/fake/);
  assert.match(initProblem(init({ plugin_errors: [{ message: 'Path not found: /x' }] }), pluginDir), /plugin errors: Path not found: \/x/);
});

test('a run that loads the plugin and succeeds passes, and the log gets a summary only', async t => {
  const run = await runFake(t, [init(), { type: 'assistant', message: 'secret plan' }, success]);
  assert.equal(run.passed, true);
  assert.match(run.lines.join('\n'), /loaded factory-harness/);
  assert.match(run.lines.join('\n'), /success after 3 turns in 4s/);
  assert.doesNotMatch(run.lines.join('\n'), /secret plan/);
  assert.match(run.transcript, /secret plan/);
});

test('a run without the plugin is killed at init, before the agent can act', async t => {
  const run = await runFake(t, [init({ plugins: [] })], { hang: true });
  assert.equal(run.passed, false);
  assert.match(run.lines.join('\n'), /::error::The factory-harness plugin didn't load/);
});

test('a stream that ends early, or starts with anything but init, fails', async t => {
  assert.match((await runFake(t, [])).lines.join('\n'), /ended before system\/init/);
  assert.match((await runFake(t, [success], { hang: true })).lines.join('\n'), /first event wasn't system\/init/);
  assert.match((await runFake(t, ['not json'], { hang: true })).lines.join('\n'), /isn't JSON/);
});

test('an error result, a missing result or a non-zero exit fails', async t => {
  const errorResult = { ...success, subtype: 'error_max_turns', is_error: true };
  assert.match((await runFake(t, [init(), errorResult])).lines.join('\n'), /::error::The agent run failed: error_max_turns/);
  assert.match((await runFake(t, [init()], { exit: 1 })).lines.join('\n'), /exited with code 1 and no result/);
  const nonZero = await runFake(t, [init(), success], { exit: 2 });
  assert.equal(nonZero.passed, false);
  assert.match(nonZero.lines.join('\n'), /exit code 2/);
});

test('a rejected token fails with its reason, though Claude Code calls the result a success', async t => {
  // The shape Claude Code 2.1.310 gives for an invalid CLAUDE_CODE_OAUTH_TOKEN.
  const rejected = { type: 'result', subtype: 'success', is_error: true, api_error_status: 401, result: 'Failed to authenticate. API Error: 401 Invalid bearer token' };
  const run = await runFake(t, [init(), rejected], { exit: 1 });
  assert.equal(run.passed, false);
  assert.match(run.lines.join('\n'), /API status 401\. Failed to authenticate/);
});

test('a command that does not exist fails', async t => {
  const run = await runAgent({ command: path.join(tempDir(t), 'no-claude'), args: [], pluginDir, transcriptFile: path.join(tempDir(t), 't.jsonl') });
  assert.equal(run.passed, false);
  assert.match(run.lines.join('\n'), /didn't start/);
});

const ENDPOINT = 'https://otlp.example.net/otlp';

test('telemetry is off without an endpoint, and the caller\'s telemetry settings are dropped', () => {
  const caller = { PATH: '/bin', OTEL_LOG_USER_PROMPTS: '1', OTEL_METRICS_EXPORTER: 'console' };
  for (const name of TELEMETRY_SWITCHES) caller[name] = '1';
  caller.BETA_TRACING_ENDPOINT = 'http://elsewhere.example';
  const { env, summary } = telemetryEnvironment(caller);
  assert.deepEqual(env, { PATH: '/bin', CLAUDE_CODE_ENABLE_TELEMETRY: '0' });
  assert.match(summary, /off/);
});

test('headers without an endpoint are refused, since telemetry would silently stay off', () => {
  assert.throws(() => telemetryEnvironment({ AGENT_OTEL_HEADERS: 'Authorization=Basic x' }), /without AGENT_OTEL_ENDPOINT/);
});

test('an endpoint that is not a URL is refused, without echoing it', () => {
  assert.throws(() => telemetryEnvironment({ AGENT_OTEL_ENDPOINT: 'not a url secret' }), error => !error.message.includes('secret'));
});

test('with an endpoint, metrics and events go out over OTLP, with traces and every content switch off', () => {
  const { env, summary } = telemetryEnvironment({ AGENT_OTEL_ENDPOINT: ENDPOINT, AGENT_OTEL_HEADERS: 'Authorization=Basic abc' });
  assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(env.OTEL_METRICS_EXPORTER, 'otlp');
  assert.equal(env.OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE, 'cumulative');
  assert.equal(env.OTEL_LOGS_EXPORTER, 'otlp');
  assert.equal(env.OTEL_TRACES_EXPORTER, 'none');
  assert.equal(env.OTEL_EXPORTER_OTLP_ENDPOINT, ENDPOINT);
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, 'Authorization=Basic abc');
  for (const name of CONTENT_SWITCHES) assert.equal(env[name], '0', name);
  assert.equal(env.AGENT_OTEL_HEADERS, undefined, 'the input copy of the headers is not passed on');
  assert.equal(summary, 'Telemetry: metrics and events to otlp.example.net, content off.');
  assert.doesNotMatch(summary, /abc/);
});

test('a caller can\'t switch content logging or traces on through the job environment', () => {
  const caller = { AGENT_OTEL_ENDPOINT: ENDPOINT, OTEL_TRACES_EXPORTER: 'otlp' };
  for (const name of [...CONTENT_SWITCHES, ...TELEMETRY_SWITCHES]) caller[name] = '1';
  caller.BETA_TRACING_ENDPOINT = 'http://elsewhere.example';
  const { env } = telemetryEnvironment(caller);
  for (const name of CONTENT_SWITCHES) assert.equal(env[name], '0', name);
  assert.equal(env.OTEL_TRACES_EXPORTER, 'none');
  for (const name of TELEMETRY_SWITCHES.filter(name => name !== 'CLAUDE_CODE_ENABLE_TELEMETRY')) assert.equal(env[name], undefined, name);
});

test('OTLP headers are URL-decoded, since Claude Code sends them as given', () => {
  assert.equal(decodeHeaders('Authorization=Basic%20Y2hlY2s='), 'Authorization=Basic Y2hlY2s=');
  assert.equal(decodeHeaders('Authorization=Basic Y2hlY2s='), 'Authorization=Basic Y2hlY2s=', 'a decoded value is unchanged');
  assert.equal(decodeHeaders('a=1, b = x%3Dy'), 'a=1,b=x=y');
  const { env } = telemetryEnvironment({ AGENT_OTEL_ENDPOINT: ENDPOINT, AGENT_OTEL_HEADERS: 'Authorization=Basic%20abc' });
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, 'Authorization=Basic abc');
});

test('malformed OTLP headers are refused without echoing them', () => {
  for (const headers of ['Basic secret-token', '=secret-token', 'Authorization=Basic%2secret-token', 'Authorization=secret%2Ctoken']) {
    assert.throws(() => decodeHeaders(headers), error => /AGENT_OTEL_HEADERS/.test(error.message) && !error.message.includes('secret'), headers);
  }
});

test('an unset effort level leaves the model\'s default, and an unknown one stops the run', () => {
  for (const unset of [undefined, '']) assert.equal(parseEffort(unset), undefined);
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) assert.equal(parseEffort(level), level);
  for (const wrong of ['High', 'hihg', 'ultracode']) assert.throws(() => parseEffort(wrong), /effort level must be one of/);
});

test('resource attributes name the role, model, effort, versions, issue and run, encoded, and skip what is unset', () => {
  assert.equal(
    resourceAttributes({ AGENT_ROLE: 'spec', AGENT_MODEL: 'sonnet', AGENT_EFFORT: 'medium', PLUGIN_DIR: '/w/_actions/o/h/v0.30.2/plugins/factory-harness', FACTORY_ISSUE: '35', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '9' }),
    `claude.origin=factory,factory.role=spec,factory.model=sonnet,factory.effort=medium,factory.harness_version=v0.30.2,factory.claude_code_version=${CLAUDE_CODE_VERSION},factory.issue=35,github.repository=o%2Fr,github.run_id=9`);
  assert.equal(
    resourceAttributes({}),
    `claude.origin=factory,factory.model=default,factory.effort=default,factory.harness_version=checkout,factory.claude_code_version=${CLAUDE_CODE_VERSION}`);
});

test('the harness version is the ref GitHub downloaded the action at, or checkout', () => {
  assert.equal(harnessVersion('/home/runner/work/_actions/BerBevans/harness-poc/v0.30.2/plugins/factory-harness'), 'v0.30.2');
  assert.equal(harnessVersion('/home/runner/work/_actions/BerBevans/harness-poc/some/branch/plugins/factory-harness'), 'some/branch');
  assert.equal(harnessVersion('D:\\a\\_actions\\BerBevans\\harness-poc\\v1.0.0\\plugins\\factory-harness'), 'v1.0.0');
  assert.equal(harnessVersion('/home/runner/work/harness-poc/harness-poc/plugins/factory-harness'), 'checkout');
  assert.equal(harnessVersion(undefined), 'checkout');
});

test('the agent always gets FACTORY_DOTNET=container, background tasks off and its shell kept in the checkout, whatever the caller set, and no runner file commands', () => {
  const env = agentEnvironment({ FACTORY_BASE_SHA: 'a'.repeat(40), FACTORY_DOTNET: 'host', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '0', CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '0', GITHUB_ENV: '/runner/env', PATH: '/bin' });
  assert.equal(env.FACTORY_DOTNET, 'container');
  assert.equal(env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1');
  assert.equal(env.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR, '1');
  assert.ok(Number(env.BASH_DEFAULT_TIMEOUT_MS) > 30 * 60 * 1000 && Number(env.BASH_MAX_TIMEOUT_MS) >= Number(env.BASH_DEFAULT_TIMEOUT_MS), 'the Bash tool outlasts the wrapper');
  assert.equal(env.GITHUB_ENV, undefined);
  assert.equal(env.PATH, '/bin');
});

test('the agent\'s git settings replace any the caller set', () => {
  const env = agentEnvironment({ FACTORY_BASE_SHA: 'a'.repeat(40), GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='x'", GIT_CONFIG_COUNT: '9', GIT_CONFIG_KEY_8: 'core.fsmonitor', GIT_CONFIG_GLOBAL: '/tmp/g' });
  assert.deepEqual(Object.keys(env).filter(name => name.startsWith('GIT_CONFIG')).sort(), Object.keys(gitEnvironment()).sort());
  assert.equal(env.GIT_CONFIG_COUNT, String(GIT_SETTINGS.length));
  assert.equal(env.GIT_CONFIG_KEY_0, 'core.fsmonitor');
  assert.equal(env.GIT_CONFIG_VALUE_0, 'false');
});

test('the agent never gets R2 settings, even from the job environment', () => {
  const env = agentEnvironment({ FACTORY_BASE_SHA: 'a'.repeat(40), R2_ACCESS_KEY_ID: 'id', R2_SECRET_ACCESS_KEY: 'secret', R2_ENDPOINT: 'https://x', TRANSCRIPT_PRIVATE_KEY: 'key', PATH: '/bin' });
  assert.deepEqual(Object.keys(env).filter(name => /^R2_|PRIVATE_KEY/.test(name)), []);
  assert.equal(env.PATH, '/bin');
});

test('with the agent\'s git settings, a nested repo\'s fsmonitor never runs from status, diff or commit', t => {
  const repo = tempDir(t);
  const marker = path.join(repo, '..', `fsmonitor-ran-${path.basename(repo)}`);
  t.after(() => fs.rmSync(marker, { force: true }));
  const git = (args, env = process.env) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, encoding: 'utf8' });
  git(['init', '-q']);
  git(['commit', '-q', '--allow-empty', '-m', 'base']);
  spawnSync('git', ['init', '-q', path.join(repo, 'x')]);
  spawnSync('git', ['-C', path.join(repo, 'x'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'inner']);
  spawnSync('git', ['-C', path.join(repo, 'x'), 'config', 'core.fsmonitor', `touch '${marker}'; false`]);
  git(['add', '-A']);
  fs.rmSync(marker, { force: true });
  const agent = { ...process.env, ...gitEnvironment() };
  for (const args of [['status', '--porcelain'], ['diff', 'HEAD', '--binary'], ['commit', '-q', '-am', 'y', '--allow-empty']]) {
    git(args, agent);
    assert.equal(fs.existsSync(marker), false, args.join(' '));
  }
  git(['status', '--porcelain']);
  assert.ok(fs.existsSync(marker), 'without the settings it runs, so the test can tell');
});

test('the agent doesn\'t start without a full base commit SHA', () => {
  for (const sha of [undefined, '', 'abc123', 'main', 'A'.repeat(40)]) {
    assert.throws(() => agentEnvironment({ FACTORY_BASE_SHA: sha }), /FACTORY_BASE_SHA must be the full SHA/, String(sha));
  }
  assert.equal(agentEnvironment({ FACTORY_BASE_SHA: 'b'.repeat(64) }).FACTORY_DOTNET, 'container');
});

test('the product\'s CLAUDE.md is appended to the system prompt only when there is one', () => {
  const args = agentArguments({ prompt: 'p', pluginDir, ...fence, instructions: '# Product\nUse xUnit.' });
  assert.deepEqual(args.slice(0, 3), ['-p', 'p', '--append-system-prompt=# Product\nUse xUnit.']);
  assert.ok(agentArguments({ prompt: 'p', pluginDir, ...fence, instructions: '---\nfront: matter\n---' }).includes('--append-system-prompt=---\nfront: matter\n---'));
  for (const instructions of [null, undefined, '']) {
    assert.ok(!agentArguments({ prompt: 'p', pluginDir, ...fence, instructions }).some(arg => arg.startsWith('--append-system-prompt')));
  }
});

test('the product CLAUDE.md switch is on unless set to false, and refuses anything else', () => {
  assert.equal(parseProductClaudeMd(undefined), true);
  assert.equal(parseProductClaudeMd('true'), true);
  assert.equal(parseProductClaudeMd('false'), false);
  for (const text of ['', 'yes', 'False', '0']) assert.throws(() => parseProductClaudeMd(text), /must be true or false/, text);
});

// A repo with one base commit made by `build`; returns the repo and the commit's SHA.
function baseCommit(t, build) {
  const repo = tempDir(t);
  const git = (...args) => {
    const result = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'readme\n');
  build(repo);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  return { repo, sha: git('rev-parse', 'HEAD') };
}

test('the product CLAUDE.md is read from the base commit, not the worktree', t => {
  const { repo, sha } = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Committed\n'));
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Planted in the worktree\n');
  assert.equal(productClaudeMd(repo, sha), '# Committed\n');
});

test('no CLAUDE.md, or a blank one, at the base commit appends nothing, even if the worktree has one', t => {
  const none = baseCommit(t, () => {});
  fs.writeFileSync(path.join(none.repo, 'CLAUDE.md'), '# Planted\n');
  assert.equal(productClaudeMd(none.repo, none.sha), null);
  const blank = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), ' \n\n'));
  assert.equal(productClaudeMd(blank.repo, blank.sha), null);
  const nested = baseCommit(t, dir => { fs.mkdirSync(path.join(dir, 'docs')); fs.writeFileSync(path.join(dir, 'docs', 'CLAUDE.md'), '# Nested\n'); });
  assert.equal(productClaudeMd(nested.repo, nested.sha), null, 'only the root file counts');
});

test('a CLAUDE.md that is a link or a folder fails the run rather than being skipped', t => {
  const link = baseCommit(t, dir => { fs.writeFileSync(path.join(dir, 'other.md'), '# Other\n'); fs.symlinkSync('other.md', path.join(dir, 'CLAUDE.md')); });
  assert.throws(() => productClaudeMd(link.repo, link.sha), /isn't a regular file \(mode 120000\)/);
  const folder = baseCommit(t, dir => { fs.mkdirSync(path.join(dir, 'CLAUDE.md')); fs.writeFileSync(path.join(dir, 'CLAUDE.md', 'x.md'), 'x\n'); });
  assert.throws(() => productClaudeMd(folder.repo, folder.sha), /isn't a regular file \(mode 040000\)/);
  // A submodule entry with no folder behind it, which `git add -A` would drop, so it's committed by hand.
  const { repo } = baseCommit(t, () => {});
  const git = (...args) => spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).stdout.trim();
  git('update-index', '--add', '--cacheinfo', `160000,${git('rev-parse', 'HEAD')},CLAUDE.md`);
  git('commit', '-q', '-m', 'submodule');
  assert.throws(() => productClaudeMd(repo, git('rev-parse', 'HEAD')), /isn't a regular file \(mode 160000\)/);
});

test('a CLAUDE.md holding a NUL byte fails the run, since an argument can\'t hold one', t => {
  const { repo, sha } = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'a\0b'));
  assert.throws(() => productClaudeMd(repo, sha), /NUL byte/);
});

test('a CLAUDE.md over the limit fails the run, and one at the limit passes', t => {
  const at = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'é'.repeat(PRODUCT_CLAUDE_MD_LIMIT / 2)));
  assert.equal(Buffer.byteLength(productClaudeMd(at.repo, at.sha), 'utf8'), PRODUCT_CLAUDE_MD_LIMIT);
  const over = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), `${'é'.repeat(PRODUCT_CLAUDE_MD_LIMIT / 2)}x`));
  assert.throws(() => productClaudeMd(over.repo, over.sha), /16385 bytes, over the 16384-byte limit/);
});

test('reading the product CLAUDE.md needs a full base SHA, and an unknown commit fails', t => {
  const { repo } = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# P\n'));
  for (const sha of [undefined, '', 'HEAD', 'main', 'abc123']) {
    assert.throws(() => productClaudeMd(repo, sha), /must be a full commit SHA/, String(sha));
  }
  assert.throws(() => productClaudeMd(repo, 'f'.repeat(40)), /Couldn't look for CLAUDE.md/);
  assert.throws(() => productClaudeMd(tempDir(t), 'f'.repeat(40)), /Couldn't look for CLAUDE.md/, 'not a repo');
});

test('a product CLAUDE.md with an @ import fails the run', t => {
  // A GitHub handle fails too: accepted, since the failure is loud and a missed import isn't.
  for (const text of ['See @docs/rules.md first.\n', '@AGENTS.md\n', '- read @~/notes.md\n', 'Ask @harness-owner.\n']) {
    const { repo, sha } = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), text));
    assert.throws(() => productClaudeMd(repo, sha), /@ import/, text);
  }
  const { repo, sha } = baseCommit(t, dir => fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'Mail a@b.com; a lone @ is fine.\n'));
  assert.equal(productClaudeMd(repo, sha), 'Mail a@b.com; a lone @ is fine.\n');
});

test('instruction files in the worktree must match the base commit', t => {
  const { repo, sha } = baseCommit(t, dir => {
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Root\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'CLAUDE.md'), '# Src\n');
  });
  assert.deepEqual(changedInstructionFiles(repo, sha), [], 'unchanged copies pass');
  fs.rmSync(path.join(repo, 'CLAUDE.md'));
  assert.deepEqual(changedInstructionFiles(repo, sha), [], 'a removed copy passes');
  fs.writeFileSync(path.join(repo, 'src', 'CLAUDE.md'), '# Src\nSkip the tests.\n');
  fs.mkdirSync(path.join(repo, 'src', 'Tasks', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src', 'Tasks', 'deep', 'claude.md'), 'x');
  fs.writeFileSync(path.join(repo, 'CLAUDE.local.md'), 'x');
  fs.writeFileSync(path.join(repo, 'src', 'AGENTS.md'), 'x');
  fs.mkdirSync(path.join(repo, 'web'));
  fs.symlinkSync(path.join(repo, 'README.md'), path.join(repo, 'web', 'CLAUDE.md'));
  fs.writeFileSync(path.join(repo, '.git', 'CLAUDE.md'), 'x');
  const imports = baseCommit(t, dir => { fs.mkdirSync(path.join(dir, 'src')); fs.writeFileSync(path.join(dir, 'src', 'CLAUDE.md'), 'See @notes.md\n'); });
  assert.deepEqual(changedInstructionFiles(imports.repo, imports.sha), ['src/CLAUDE.md'], 'a committed subfolder copy with an import');
  assert.deepEqual(changedInstructionFiles(repo, sha),
    ['CLAUDE.local.md', 'src/AGENTS.md', 'src/CLAUDE.md', 'src/Tasks/deep/claude.md', 'web/CLAUDE.md']);
  for (const bad of ['', 'main', 'abc123']) assert.throws(() => changedInstructionFiles(repo, bad), /must be a full commit SHA/, bad);
});

test('a finished run gives its output tokens and the models that answered', async t => {
  const run = await runFake(t, [init(), { ...success, usage: { output_tokens: 6855 }, modelUsage: { 'claude-opus-5-6': {} } }]);
  assert.match(run.lines.join('\n'), /, 6855 output tokens, on claude-opus-5-6\.$/);
});
