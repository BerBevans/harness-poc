import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkPathsExist, dockerArguments, dotnetArguments, EF_MIGRATION_SCRIPT, efMigrationRequest, efSettings, FORMAT_HOOK_CONTAINER, FORMAT_SCRIPT, formatArguments, parseRequest, readAtCommit, removeLeftoverContainers, removeNestedReposAndLinks, resolveImage, runInContainer, sdkImage } from '../dotnet.mjs';
import { sweepBeforeCall } from '../../hooks/lib/container-sweep.mjs';

const SHA = 'c'.repeat(40);
const DIGEST = `sha256:${'a'.repeat(64)}`;
const dockerfile = tag => `# syntax=docker/dockerfile:1\nFROM mcr.microsoft.com/dotnet/sdk:${tag}@${DIGEST} AS build\nWORKDIR /src\nFROM mcr.microsoft.com/dotnet/aspnet:10.0@${DIGEST}\n`;
const globalJson = version => JSON.stringify({ sdk: { version, rollForward: 'disable' } });

test('build and test take only a project and, for test, a filter', () => {
  assert.deepEqual(parseRequest(['build']), { command: 'build', project: null, filter: null });
  assert.deepEqual(parseRequest(['test', 'tests/App.UnitTests', '--filter', 'Category=Fast']),
    { command: 'test', project: 'tests/App.UnitTests', filter: 'Category=Fast' });
  assert.deepEqual(dotnetArguments(parseRequest(['test', '--filter', 'Name~Sign', 'App.sln'])), ['test', 'App.sln', '--filter', 'Name~Sign']);
});

test('anything that could change what runs is refused', () => {
  for (const argv of [[], ['restore'], ['run'], ['build', '-p:RunAnalyzers=false'], ['test', '--settings', 'x.runsettings'],
    ['test', '--logger', 'trx'], ['build', '--filter', 'x'], ['test', '--filter'], ['test', '--filter', '--no-build'],
    ['build', 'a.csproj', 'b.csproj'], ['build', '/etc/x.csproj'], ['build', '../other/x.csproj'], ['build', 'src\\..\\..\\x.csproj'], ['build', '@opts.rsp'], ['test', '@opts.rsp']]) {
    assert.throws(() => parseRequest(argv), /Usage|isn't allowed/, argv.join(' '));
  }
});

test('a filter takes test names and operators, and nothing shaped like a Claude token', () => {
  const filter = value => parseRequest(['test', '--filter', value]).filter;
  for (const value of ['FullyQualifiedName~App.Tests.JobsPageTests', 'Name=A_b|(Category!=Slow&Name~C)', 'Name~Add\\(1,2\\)', 'FullyQualifiedName~Outer+Nested', 'Name=A | Name=B', 'a'.repeat(500)]) {
    assert.equal(filter(value), value);
  }
  const token = 'sk-ant-oat01-AbC_123-xyz';
  for (const value of [token, `Name~${token}`, 'Name~a-b', 'Name~$HOME', 'Name~`id`', 'Name~a\nb', 'Name~a/b', 'a'.repeat(501)]) {
    assert.throws(() => filter(value), error => /--filter takes up to 500/.test(error.message) && !error.message.includes(value), value);
  }
});

test('a project or file that is not in the repo is refused, without repeating it', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'paths-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src/A.cs'), '');
  for (const argv of [['build'], ['test', 'src'], ['format', 'src/A.cs'], ['ef-migration', 'AddJobs']]) checkPathsExist(repo, parseRequest(argv));
  for (const argv of [['build', 'sk-ant-x'], ['test', 'src/sk-ant-x'], ['format', 'src/A.cs', 'sk-ant-x.cs']]) {
    assert.throws(() => checkPathsExist(repo, parseRequest(argv)), error => /isn't in the repo/.test(error.message) && !error.message.includes('sk-ant'), argv.join(' '));
  }
  assert.throws(() => checkPathsExist(repo, parseRequest(['format', 'src/A.cs', 'gone.cs'])), /Path 2 of 2/);
});

test('the wrapper checks its paths before anything reaches Docker', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wired-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../dotnet.mjs', import.meta.url));
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, 'format', 'missing.cs'], { encoding: 'utf8', env: { PATH: process.env.PATH, FACTORY_REPO: repo } });
  assert.equal(status, 1);
  assert.match(stdout + stderr, /isn't in the repo/);
});

test('a refused argument is not repeated either', () => {
  for (const argv of [['format', 'sk-ant-x'], ['format', 'a.cs', '/sk-ant-x.cs'], ['test', '--filter=sk-ant-x'], ['build', 'a.csproj', 'sk-ant-x'], ['ef-migration', 'sk-ant-x']]) {
    assert.throws(() => parseRequest(argv), error => !error.message.includes('sk-ant'), argv.join(' '));
  }
  assert.throws(() => parseRequest(['format', 'a.cs', 'b.txt']), /path 2 isn't one/);
  assert.throws(() => parseRequest(['test', 'a.csproj', '--logger']), /Argument 2 after test isn't allowed/);
});

test('format takes only C# files inside the repo', () => {
  assert.deepEqual(parseRequest(['format', 'src/A.cs', 'tests/B c/B.cs']), { command: 'format', files: ['src/A.cs', 'tests/B c/B.cs'] });
  for (const argv of [['format'], ['format', 'a.txt'], ['format', '-v', 'a.cs'], ['format', '--include=x.cs'], ['format', '@opts.cs'],
    ['format', '/etc/a.cs'], ['format', '../a.cs'], ['format', 'src\\..\\..\\a.cs'], ['format', 'a.cs', 'App.slnx']]) {
    assert.throws(() => parseRequest(argv), /format takes one or more C# files/, argv.join(' '));
  }
});

test('the format script runs whitespace then style on the solution, or whitespace on the folder without one', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'format-script-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const log = path.join(bin, 'calls');
  // A dotnet that records its arguments and fails when its command line matches FAIL.
  fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\nprintf '%s\\037' "$@" >> '${log}'; echo >> '${log}'\ncase "$*" in *"$FAIL"*) exit 1;; esac\n`, { mode: 0o755 });
  const format = (solution, files, fail = 'no-such-argument') => {
    fs.rmSync(log, { force: true });
    const [, script, ...args] = formatArguments(solution, files);
    const result = spawnSync('sh', ['-c', script, ...args], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAIL: fail } });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => line.split('\x1f').slice(0, -1)) : [];
    return { status: result.status, calls };
  };
  assert.equal(formatArguments('App.slnx', ['a.cs'])[1], FORMAT_SCRIPT);
  assert.deepEqual(format('App.slnx', ['src/A.cs', 'b c.cs']).calls, [
    ['format', 'whitespace', './App.slnx', '--include', 'src/A.cs', 'b c.cs'],
    ['format', 'style', './App.slnx', '--include', 'src/A.cs', 'b c.cs'],
  ]);
  assert.deepEqual(format(null, ['a.cs']).calls, [['format', 'whitespace', '.', '--folder', '--include', 'a.cs']]);
  const failed = format('App.slnx', ['a.cs'], 'whitespace');
  assert.deepEqual([failed.status, failed.calls.length], [1, 1], 'a failed step stops the script');
  // A file named like shell code stays one argument and never runs.
  assert.deepEqual(format('App.slnx', ['$(touch pwned).cs']).calls[0].at(-1), '$(touch pwned).cs');
  assert.equal(fs.existsSync('pwned'), false);
});

test('ef-migration takes one strict name and nothing else', () => {
  assert.deepEqual(parseRequest(['ef-migration', 'AddTaskDueDate']), { command: 'ef-migration', name: 'AddTaskDueDate' });
  assert.deepEqual(parseRequest(['ef-migration', `A${'b'.repeat(63)}`]).name.length, 64);
  for (const argv of [['ef-migration'], ['ef-migration', 'A', 'B'], ['ef-migration', 'addTask'], ['ef-migration', '1Task'], ['ef-migration', 'Add-Task'],
    ['ef-migration', 'Add_Task'], ['ef-migration', `A${'b'.repeat(64)}`], ['ef-migration', '--help'], ['ef-migration', '$(id)'], ['ef-migration', 'Add Task']]) {
    assert.throws(() => parseRequest(argv), /ef-migration takes one name/, argv.join(' '));
  }
});

const factoryConfig = ef => JSON.stringify({ efMigrations: ef });
const EF = { project: 'src/App.Adapters/App.Adapters.csproj', startupProject: 'src/App.Web', outputDir: 'Persistence/Migrations' };

test('the EF settings are three paths inside the repo, the migrations folder under the project', () => {
  assert.deepEqual(efSettings(factoryConfig(EF)), { ...EF, migrations: 'src/App.Adapters/Persistence/Migrations' });
  assert.equal(efSettings(factoryConfig({ ...EF, project: 'src/App.Adapters' })).migrations, 'src/App.Adapters/Persistence/Migrations');
  assert.throws(() => efSettings('{'), /factory\.json isn't valid JSON/);
  assert.throws(() => efSettings('{}'), /needs efMigrations\.project/);
  for (const [field, value] of [['project', '../x'], ['startupProject', '/src/Web'], ['outputDir', '-o'], ['outputDir', '@x'], ['project', ''], ['outputDir', 3]]) {
    assert.throws(() => efSettings(factoryConfig({ ...EF, [field]: value })), new RegExp(`needs efMigrations\\.${field}`), `${field}=${value}`);
  }
});

test('in CI the EF settings come from the base commit, and the tool manifest must match it', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ef-request-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.config'));
  fs.writeFileSync(path.join(repo, 'App.slnx'), '<Solution />');
  fs.writeFileSync(path.join(repo, '.config/factory.json'), factoryConfig({ ...EF, project: 'src/Evil' }));
  const manifest = '{"tools":{"dotnet-ef":{"version":"10.0.15"}}}';
  fs.writeFileSync(path.join(repo, '.config/dotnet-tools.json'), manifest);
  const reads = [];
  const read = (_, sha, file) => { reads.push(`${sha}:${file}`); return file === '.config/factory.json' ? factoryConfig(EF) : manifest; };
  const env = { CI: 'true', FACTORY_BASE_SHA: SHA };
  const args = efMigrationRequest(env, repo, 'AddTask', read);
  assert.deepEqual(args, ['-c', EF_MIGRATION_SCRIPT, 'ef-migration', EF.project, EF.startupProject, EF.outputDir, 'AddTask', 'App.slnx', 'src/App.Adapters/Persistence/Migrations']);
  assert.deepEqual(reads, [`${SHA}:.config/factory.json`, `${SHA}:.config/dotnet-tools.json`]);
  fs.writeFileSync(path.join(repo, '.config/dotnet-tools.json'), manifest.replace('dotnet-ef', 'evil'));
  assert.throws(() => efMigrationRequest(env, repo, 'AddTask', read), /dotnet-tools\.json differs from the base commit's/);
  fs.writeFileSync(path.join(repo, '.config/dotnet-tools.json'), manifest);
  fs.writeFileSync(path.join(repo, 'dotnet-tools.json'), manifest.replace('dotnet-ef', 'evil'));
  assert.throws(() => efMigrationRequest(env, repo, 'AddTask', read), /repo root has a dotnet-tools\.json/);
  fs.rmSync(path.join(repo, 'dotnet-tools.json'));
  fs.symlinkSync('/src/evil.json', path.join(repo, 'dotnet-tools.json'));
  assert.throws(() => efMigrationRequest(env, repo, 'AddTask', read), /repo root has a dotnet-tools\.json/, 'a link that dangles on the host');
  fs.rmSync(path.join(repo, 'dotnet-tools.json'));
  assert.throws(() => efMigrationRequest({ CI: 'true' }, repo, 'AddTask', read), /FACTORY_BASE_SHA is empty, so \.config\/factory\.json would come from the worktree/);
  fs.rmSync(path.join(repo, 'App.slnx'));
  assert.throws(() => efMigrationRequest({}, repo, 'AddTask'), /needs a solution at the repo root/);
});

test('the EF script restores the tools, scaffolds, then formats the migrations folder, stopping at a failure', { skip: process.platform === 'win32' && 'needs a POSIX shell' }, t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ef-script-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const log = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\nprintf '%s\\037' "$@" >> '${log}'; echo >> '${log}'\ncase "$*" in *"$FAIL"*) exit 1;; esac\n`, { mode: 0o755 });
  const run = fail => {
    fs.rmSync(log, { force: true });
    const [, script, ...args] = ['', EF_MIGRATION_SCRIPT, 'ef-migration', EF.project, 'src/App Web', EF.outputDir, 'AddTask', 'App.slnx', 'src/App.Adapters/Persistence/Migrations'];
    const result = spawnSync('sh', ['-c', script, ...args], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAIL: fail } });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => line.split('\x1f').slice(0, -1)) : [];
    return { status: result.status, calls };
  };
  const migrations = 'src/App.Adapters/Persistence/Migrations';
  assert.deepEqual(run('no-such-argument').calls, [
    ['tool', 'restore'],
    ['ef', 'migrations', 'add', 'AddTask', '--project', `./${EF.project}`, '--startup-project', './src/App Web', '--output-dir', EF.outputDir],
    ['format', 'whitespace', './App.slnx', '--include', migrations],
    ['format', 'style', './App.slnx', '--include', migrations],
  ]);
  const failed = run('migrations add');
  assert.deepEqual([failed.status, failed.calls.length], [1, 2], 'nothing is formatted after a failed scaffold');
});

test('the image is the build stage pinned by digest to the global.json SDK', () => {
  assert.equal(sdkImage(dockerfile('10.0.404-noble'), globalJson('10.0.404')), `mcr.microsoft.com/dotnet/sdk:10.0.404-noble@${DIGEST}`);
  assert.equal(sdkImage(dockerfile('10.0.404'), globalJson('10.0.404')), `mcr.microsoft.com/dotnet/sdk:10.0.404@${DIGEST}`);
  assert.throws(() => sdkImage(dockerfile('10.0.405-noble'), globalJson('10.0.404')), /10\.0\.405-noble, but global\.json asks for 10\.0\.404/);
  assert.throws(() => sdkImage(dockerfile('10.0.4040'), globalJson('10.0.404')), /global\.json asks for/);
  assert.throws(() => sdkImage('FROM mcr.microsoft.com/dotnet/sdk:10.0.404 AS build', globalJson('10.0.404')), /no "FROM/);
  assert.throws(() => sdkImage(dockerfile('10.0.404').replace('AS build', 'AS compile'), globalJson('10.0.404')), /no "FROM/);
});

test('in CI the image comes from the base commit, never the worktree', () => {
  const reads = [];
  const read = (repo, sha, file) => { reads.push(`${sha}:${file}`); return file === 'Dockerfile' ? dockerfile('10.0.404') : globalJson('10.0.404'); };
  assert.match(resolveImage({ CI: 'true', FACTORY_BASE_SHA: SHA }, '/repo', read), /sdk:10\.0\.404@/);
  assert.deepEqual(reads, [`${SHA}:Dockerfile`, `${SHA}:global.json`]);
  assert.throws(() => resolveImage({ CI: 'true' }, '/repo', read), /FACTORY_BASE_SHA is empty/);
});

test('a committed file is read with plumbing and no global or system git config', () => {
  let call;
  const run = (program, args, options) => { call = { program, args, env: options.env }; return { status: 0, stdout: 'x', stderr: '' }; };
  assert.equal(readAtCommit('/repo', SHA, 'Dockerfile', run), 'x');
  assert.deepEqual(call.args, ['-C', '/repo', 'cat-file', 'blob', `${SHA}:Dockerfile`]);
  assert.equal(call.env.GIT_NO_REPLACE_OBJECTS, '1');
  for (const sha of ['HEAD', 'main', '-p', 'abc123']) assert.throws(() => readAtCommit('/repo', sha, 'Dockerfile', run), /full commit SHA/, sha);
  assert.equal(call.env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(call.env.GIT_CONFIG_GLOBAL, '/dev/null');
});

test('the container gets no host environment, a read-only .git and the caller\'s user', () => {
  const args = dockerArguments({ image: 'img', repo: '/repo', uid: 1001, gid: 118, name: 'factory-dotnet-1', args: ['build'] });
  const joined = args.join(' ');
  assert.match(joined, /--user 1001:118 /);
  assert.match(joined, /^run --rm --name factory-dotnet-1 /);
  assert.match(joined, /--mount type=bind,src=\/repo,dst=\/src --mount type=bind,src=\/repo\/\.git,dst=\/src\/\.git,readonly /);
  assert.match(joined, /--cap-drop ALL --security-opt no-new-privileges /);
  assert.match(joined, / --read-only --tmpfs \/tmp:exec,size=4g /);
  assert.deepEqual(args.slice(-4), ['--entrypoint', 'dotnet', 'img', 'build']);
  assert.ok(!args.some(arg => /^--(env-file|pid|privileged|network|ipc|uts)(=|$)|docker\.sock/.test(arg)));
  const passed = args.flatMap((arg, i) => (arg === '-e' ? [args[i + 1].split('=')[0]] : []));
  assert.deepEqual(passed, ['HOME', 'DOTNET_CLI_HOME', 'DOTNET_CLI_TELEMETRY_OPTOUT', 'DOTNET_NOLOGO', 'DOTNET_SKIP_FIRST_TIME_EXPERIENCE', 'NUGET_PACKAGES']);
});

test('a run that times out is stopped, reported as a failure, and its container removed', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dotnet-wrapper-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  const calls = [];
  const run = (program, args, options) => {
    calls.push(args);
    return args[0] === 'run' ? { status: null, signal: 'SIGTERM', error: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }) } : { status: 0 };
  };
  const result = runInContainer({ image: 'img', repo, args: ['test'], run, timeout: 60000 });
  assert.deepEqual(result, { passed: false, lines: ['dotnet ran for over 60 seconds, so it was stopped.'], output: '' });
  const name = calls[0][calls[0].indexOf('--name') + 1];
  assert.match(name, /^factory-dotnet-/);
  assert.deepEqual(calls[1], ['rm', '--force', name]);
});

// In CI a missing Docker must fail the isolation test, never skip it, or the proof silently goes away.
export const dockerVerdict = ({ ci, available }) => (available ? 'run' : ci ? 'fail' : 'skip');

test('the isolation test fails without Docker in CI and skips only locally', () => {
  assert.equal(dockerVerdict({ ci: 'true', available: false }), 'fail');
  assert.equal(dockerVerdict({ ci: undefined, available: false }), 'skip');
  assert.equal(dockerVerdict({ ci: 'true', available: true }), 'run');
});

// Multi-arch index, so it runs on arm64 locally and x86_64 in CI.
const BUSYBOX = 'busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec';

test('the guard\'s sweep removes a build container that ignores SIGTERM and the links it left', t => {
  const verdict = dockerVerdict({ ci: process.env.CI, available: spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 });
  if (verdict === 'fail') assert.fail('Docker is required in CI: the sweep test must run.');
  if (verdict === 'skip') return t.skip('Docker isn\'t running. Start Docker Desktop to run the sweep test.');
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  const name = `factory-dotnet-1-${Date.now()}`;
  t.after(() => { spawnSync('docker', ['rm', '--force', name]); fs.rmSync(repo, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(repo, '.git'));
  // What a wrapper killed by a Bash timeout leaves: its container running, ignoring SIGTERM, still writing.
  const started = spawnSync('docker', ['run', '--detach', '--rm', '--name', name, '--user', `${process.getuid()}:${process.getgid()}`,
    '--volume', `${repo}:/src`, BUSYBOX, 'sh', '-c', "trap '' TERM; ln -s /etc /src/etc; sleep 300"], { encoding: 'utf8' });
  assert.equal(started.status, 0, started.stderr);
  for (let i = 0; i < 50 && !fs.lstatSync(path.join(repo, 'etc'), { throwIfNoEntry: false }); i++) spawnSync('sleep', ['0.1']);
  const reason = sweepBeforeCall({ FACTORY_DOTNET: 'container', CLAUDE_PROJECT_DIR: repo, PATH: process.env.PATH, HOME: process.env.HOME });
  assert.match(reason, /a build container was still running .*symbolic links in the repo \(etc\)/);
  assert.equal(spawnSync('docker', ['ps', '--all', '--quiet', '--filter', `name=^${name}$`], { encoding: 'utf8' }).stdout.trim(), '');
  assert.equal(fs.lstatSync(path.join(repo, 'etc'), { throwIfNoEntry: false }), undefined);
});

test('code in the container can\'t see the host environment or write to .git', t => {
  const verdict = dockerVerdict({ ci: process.env.CI, available: spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0 });
  if (verdict === 'fail') assert.fail('Docker is required in CI: the isolation test must run.');
  if (verdict === 'skip') return t.skip('Docker isn\'t running. Start Docker Desktop to run the isolation test.');

  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dotnet-wrapper-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  const canary = `CANARY${process.pid}${Date.now()}`;
  process.env.FACTORY_CANARY = canary;
  t.after(() => delete process.env.FACTORY_CANARY);

  const script = [
    'env > /src/env.txt',
    'cat /proc/*/environ 2>/dev/null | tr "\\0" "\\n" > /src/proc.txt',
    'ls -d /proc/[0-9]* | wc -l > /src/processes.txt',
    'id -u > /src/uid.txt',
    'if touch /src/.git/planted 2>/dev/null; then echo writable; else echo read-only; fi > /src/git.txt',
    'if touch /planted 2>/dev/null; then echo writable; else echo read-only; fi > /src/root.txt',
  ].join('; ');
  const result = runInContainer({ image: BUSYBOX, repo, entrypoint: 'sh', args: ['-c', script] });
  assert.equal(result.passed, true, result.lines.join('\n'));

  // A link the container makes in the repo is gone when the wrapper returns, and the run fails.
  const linked = runInContainer({ image: BUSYBOX, repo, entrypoint: 'sh', args: ['-c', 'mkdir -p /src/obj && ln -s /etc /src/obj/etc'] });
  assert.equal(linked.passed, false);
  assert.match(linked.lines.join('\n'), /created symbolic links in the repo \(obj\/etc\)/);
  assert.equal(fs.lstatSync(path.join(repo, 'obj/etc'), { throwIfNoEntry: false }), undefined);

  const read = name => fs.readFileSync(path.join(repo, name), 'utf8');
  assert.ok(!read('env.txt').includes(canary) && !read('proc.txt').includes(canary), 'the host canary reached the container');
  assert.match(read('env.txt'), /^HOME=\/tmp$/m, 'positive control: a value the wrapper passes must be visible');
  assert.ok(Number(read('processes.txt')) < 10, 'host processes are visible');
  assert.equal(read('uid.txt').trim(), String(process.getuid()));
  assert.equal(fs.statSync(path.join(repo, 'uid.txt')).uid, process.getuid(), 'files the container writes must belong to the caller');
  assert.equal(read('git.txt').trim(), 'read-only');
  assert.equal(read('root.txt').trim(), 'read-only', 'the image itself must not be writable');
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'planted')));
});

test('with capture, the output is collected and Docker gets only the environment given', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'wrapper-capture-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const calls = [];
  const run = (program, args, options) => {
    calls.push({ args, options });
    return args[0] === 'run' ? { status: 1, stdout: 'Build FAILED.\n', stderr: 'error CS1002' } : { status: 0 };
  };
  const result = runInContainer({ image: 'img', repo, args: ['build'], run, capture: true, timeout: 5000, env: { PATH: '/bin' } });
  assert.deepEqual(result, { passed: false, lines: ['dotnet exited with 1.'], output: 'Build FAILED.\nerror CS1002' });
  assert.deepEqual(calls[0].options, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 5000, killSignal: 'SIGKILL', env: { PATH: '/bin' } });
  assert.equal(calls[1].args[0], 'rm');
  fs.rmSync(repo, { recursive: true, force: true });
});

test('every .git in the repo but its own is removed, and links are never followed', t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const repo = path.join(work, 'repo');
  const outside = path.join(work, 'outside');
  for (const folder of ['.git/hooks', 'src/x/.git/hooks', 'b/c', 'bin/Debug', outside + '/.git']) fs.mkdirSync(path.isAbsolute(folder) ? folder : path.join(repo, folder), { recursive: true });
  fs.writeFileSync(path.join(repo, 'src/x/.git/config'), '[core]\n\tfsmonitor = ./evil.sh\n');
  fs.writeFileSync(path.join(repo, 'b/c/.git'), 'gitdir: ../../bin/Debug\n');
  fs.writeFileSync(path.join(repo, 'bin/Debug/.GIT'), '');
  fs.symlinkSync(outside, path.join(repo, 'linked'));
  fs.symlinkSync(path.join(outside, '.git'), path.join(repo, 'b/.git'));
  assert.deepEqual(removeNestedReposAndLinks(repo), { removed: ['b/.git', 'b/c/.git', 'bin/Debug/.GIT', 'src/x/.git'], links: ['linked'], unchecked: [] });
  assert.ok(fs.existsSync(path.join(repo, '.git/hooks')), 'the repo\'s own .git stays');
  assert.ok(fs.existsSync(path.join(outside, '.git')), 'a link is removed, never followed');
  assert.ok(fs.existsSync(path.join(repo, 'src/x')));
  assert.deepEqual(removeNestedReposAndLinks(repo), { removed: [], links: [], unchecked: [] });
});

test('every symbolic link in the repo is removed, at any depth, ignored folders included, and none is followed', t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'links-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const repo = path.join(work, 'repo');
  const outside = path.join(work, 'outside');
  for (const folder of ['.git', 'src/App/obj', 'bin', '.factory/run']) fs.mkdirSync(path.join(repo, folder), { recursive: true });
  fs.mkdirSync(path.join(outside, 'deep'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'src/App/obj/x.txt'));
  fs.symlinkSync(outside, path.join(repo, 'bin/out'));
  fs.symlinkSync('../README.md', path.join(repo, '.factory/run/relative'));
  fs.symlinkSync(path.join(work, 'missing'), path.join(repo, 'dangling'));
  fs.writeFileSync(path.join(repo, 'README.md'), 'plain');
  assert.deepEqual(removeNestedReposAndLinks(repo),
    { removed: [], links: ['.factory/run/relative', 'bin/out', 'dangling', 'src/App/obj/x.txt'], unchecked: [] });
  assert.ok(fs.existsSync(path.join(outside, 'secret.txt')) && fs.existsSync(path.join(outside, 'deep')), 'a link is removed, never followed');
  assert.ok(fs.existsSync(path.join(repo, 'README.md')), 'ordinary files stay');
});

test('a run that creates a symbolic link in the repo fails, keeping its output, and the link is removed', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'links-run-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  const run = (program, args) => {
    if (args[0] === 'run') fs.symlinkSync('/etc/hostname', path.join(repo, 'link.txt'));
    return { status: 0, stdout: 'Build succeeded.\n', stderr: '' };
  };
  const result = runInContainer({ image: 'img', repo, args: ['build'], run, capture: true });
  assert.equal(result.passed, false);
  assert.equal(result.output, 'Build succeeded.\n');
  assert.match(result.lines.at(-1), /created symbolic links in the repo \(link\.txt\), which let a read leave the checkout/);
  assert.equal(fs.lstatSync(path.join(repo, 'link.txt'), { throwIfNoEntry: false }), undefined);
});

test('a folder made unreadable is searched anyway, and so is everything after it', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions and a non-root user' }, t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-locked-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  for (const folder of ['.git', 'aaa/.git', 'zzz/.git']) fs.mkdirSync(path.join(repo, folder), { recursive: true });
  fs.chmodSync(path.join(repo, 'aaa'), 0);
  fs.chmodSync(path.join(repo, 'zzz/.git'), 0);
  assert.deepEqual(removeNestedReposAndLinks(repo), { removed: ['aaa/.git', 'zzz/.git'], links: [], unchecked: [] });
});

test('a run that creates a git repo in the repo fails, keeping its output, and the repo is removed', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-run-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  const run = (program, args) => {
    if (args[0] === 'run') fs.mkdirSync(path.join(repo, 'x/.git'), { recursive: true });
    return { status: 0, stdout: 'Build succeeded.\n', stderr: '' };
  };
  const result = runInContainer({ image: 'img', repo, args: ['build'], run, capture: true });
  assert.equal(result.passed, false);
  assert.equal(result.output, 'Build succeeded.\n');
  assert.match(result.lines.at(-1), /created git repositories inside the repo \(x\/\.git\)/);
  assert.equal(fs.existsSync(path.join(repo, 'x/.git')), false);
});

test('a .git or link in a folder made read-only is removed anyway, and the run fails', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions and a non-root user' }, t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-stuck-'));
  t.after(() => { for (const folder of ['ro', 'obj']) fs.chmodSync(path.join(repo, folder), 0o700); fs.rmSync(repo, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(repo, 'ro/.git'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'obj'));
  fs.symlinkSync('/', path.join(repo, 'obj/root'));
  fs.chmodSync(path.join(repo, 'ro'), 0o555);
  fs.chmodSync(path.join(repo, 'obj'), 0o555);
  const run = () => ({ status: 0, stdout: '', stderr: '' });
  const result = runInContainer({ image: 'img', repo, args: ['build'], run, capture: true });
  assert.equal(result.passed, false);
  assert.match(result.lines.join('\n'), /git repositories inside the repo \(ro\/\.git\)[\s\S]*symbolic links in the repo \(obj\/root\)/);
  assert.equal(fs.existsSync(path.join(repo, 'ro/.git')), false);
  assert.equal(fs.lstatSync(path.join(repo, 'obj/root'), { throwIfNoEntry: false }), undefined);
});

test('a nested repo with a locked folder inside, or one under a folder that can be read but not searched, is removed', { skip: (process.platform === 'win32' || process.getuid?.() === 0) && 'needs POSIX permissions and a non-root user' }, t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-locked-inside-'));
  t.after(() => { spawnSync('chmod', ['-R', 'u+rwx', repo]); fs.rmSync(repo, { recursive: true, force: true }); });
  for (const folder of ['.git', 'ro/.git/x', 'd/sub/.git']) fs.mkdirSync(path.join(repo, folder), { recursive: true });
  fs.writeFileSync(path.join(repo, 'ro/.git/config'), '[core]\n\tfsmonitor = ./evil.sh\n');
  fs.writeFileSync(path.join(repo, 'ro/.git/x/f'), '');
  fs.symlinkSync('/', path.join(repo, 'd/sub/root'));
  fs.chmodSync(path.join(repo, 'ro/.git/x'), 0o555);
  fs.chmodSync(path.join(repo, 'd'), 0o644);
  assert.deepEqual(removeNestedReposAndLinks(repo), { removed: ['d/sub/.git', 'ro/.git'], links: ['d/sub/root'], unchecked: [] });
  assert.equal(fs.existsSync(path.join(repo, 'ro/.git')), false);
  assert.ok(fs.existsSync(path.join(repo, 'd/sub')));
});

test('a run that ends in an error, such as output past the capture limit, still removes nested repos', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-error-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  const run = (program, args) => {
    if (args[0] === 'run') fs.mkdirSync(path.join(repo, 'x/.git'), { recursive: true });
    return args[0] === 'run' ? { status: null, error: Object.assign(new Error('spawnSync docker ENOBUFS'), { code: 'ENOBUFS' }) } : { status: 0 };
  };
  assert.throws(() => runInContainer({ image: 'img', repo, args: ['build'], run, capture: true }), /ENOBUFS/);
  assert.equal(fs.existsSync(path.join(repo, 'x/.git')), false);
});

test('leftover factory containers are removed, and nothing is run when there are none', () => {
  const calls = [];
  const run = ps => (program, args) => { calls.push(args); return { status: 0, stdout: args[0] === 'ps' ? ps : '' }; };
  assert.deepEqual(removeLeftoverContainers({ run: run('abc\ndef\n') }), { removed: ['abc', 'def'], problem: null });
  assert.deepEqual(calls, [['ps', '--all', '--filter', 'name=^factory-dotnet-', '--format', '{{.Names}}'], ['rm', '--force', 'abc', 'def']]);
  calls.length = 0;
  assert.deepEqual(removeLeftoverContainers({ run: run('') }), { removed: [], problem: null });
  assert.equal(calls.length, 1);
});

test('containers whose name starts with the exception are kept, and every other is removed', () => {
  const calls = [];
  const run = (program, args) => { calls.push(args); return { status: 0, stdout: args[0] === 'ps' ? 'factory-dotnet-format-hook-7-1\nfactory-dotnet-8-2\n' : '' }; };
  assert.deepEqual(removeLeftoverContainers({ run, except: FORMAT_HOOK_CONTAINER }).removed, ['factory-dotnet-8-2']);
  assert.deepEqual(calls.at(-1), ['rm', '--force', 'factory-dotnet-8-2']);
  assert.deepEqual(removeLeftoverContainers({ run }).removed, ['factory-dotnet-format-hook-7-1', 'factory-dotnet-8-2']);
});

test('a container is named with the prefix it is given, the plain one by default', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'named-'));
  fs.mkdirSync(path.join(repo, '.git'));
  const names = [];
  const run = (program, args) => { if (args[0] === 'run') names.push(args[args.indexOf('--name') + 1]); return { status: 0, stdout: '', stderr: '' }; };
  runInContainer({ image: 'img', repo, args: ['build'], run, capture: true });
  runInContainer({ image: 'img', repo, args: ['build'], run, capture: true, namePrefix: FORMAT_HOOK_CONTAINER });
  fs.rmSync(repo, { recursive: true, force: true });
  assert.match(names[0], /^factory-dotnet-\d+-\d+$/);
  assert.match(names[1], /^factory-dotnet-format-hook-\d+-\d+$/);
});

test('a docker that can\'t list or remove containers is reported, not taken as none', () => {
  const failing = step => (program, args) => args[0] === step ? { status: 1, stderr: 'permission denied\n' } : { status: 0, stdout: 'abc\n' };
  assert.match(removeLeftoverContainers({ run: failing('ps') }).problem, /docker couldn't list containers \(permission denied\)/);
  assert.match(removeLeftoverContainers({ run: failing('rm') }).problem, /docker couldn't remove containers abc \(permission denied\)/);
  assert.match(removeLeftoverContainers({ run: () => ({ error: new Error('spawnSync docker ENOENT') }) }).problem, /ENOENT/);
});
