// Builds or tests the product in a container, so the code an agent writes (MSBuild targets,
// analysers, tests) never runs on the host. On the host it could read CLAUDE_CODE_OAUTH_TOKEN from
// the environment or from another process's /proc/<pid>/environ; in the container there is no
// host environment, no host /proc, and `.git` is read-only, so it can't plant a git hook or config
// in the repo's own git folder. It could make a nested repo that host git would run code from, so
// every run ends by removing them.
//
// The image is the product Dockerfile's `build` stage, pinned by digest, which is a guardrail file
// that Dependabot bumps together with global.json. In CI it is read from the base commit, so an
// edit in the worktree can't change it.
//
// Usage: node dotnet.mjs build|test [project] [--filter <expression>]
//        node dotnet.mjs format <file.cs>...
//        node dotnet.mjs ef-migration <Name>
// Environment: FACTORY_REPO (default: the current folder), FACTORY_BASE_SHA (required when CI is set).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findSolution } from '../hooks/lib/process.mjs';
import { runIfMain } from './lib/pull-request.mjs';

const USAGE = 'Usage: dotnet.mjs build|test [project] [--filter <expression>], dotnet.mjs format <file.cs>..., or dotnet.mjs ef-migration <Name>';
export const MIGRATION_NAME = /^[A-Z][A-Za-z0-9]{0,63}$/;
// Code the agent wrote reads the container's command line and has the network, so a value passed in can
// leave. These are the usual characters of test names and filter operators. There is no hyphen, which
// every Claude token has, so `--filter "$CLAUDE_CODE_OAUTH_TOKEN"` is refused even if the guard misses
// it. The telemetry header has none and would fit: only the guard stops that one.
export const TEST_FILTER = /^[A-Za-z0-9_.,+~=!&|()\\ ]{1,500}$/;
const HOME = '/tmp';

/**
 * The request from the command line. Anything but a command, one project and a test filter is refused.
 * A refusal never repeats the value: it may be a secret, and the message goes into the transcript.
 */
export function parseRequest(argv) {
  const [command, ...rest] = argv;
  if (command === 'format') {
    const bad = rest.find(file => !isProjectPath(file) || !file.endsWith('.cs'));
    if (rest.length === 0 || bad !== undefined) throw new Error(`format takes one or more C# files in the repo${bad === undefined ? '' : `; path ${rest.indexOf(bad) + 1} isn't one`}. ${USAGE}.`);
    return { command, files: rest };
  }
  if (command === 'ef-migration') {
    if (rest.length !== 1 || !MIGRATION_NAME.test(rest[0])) throw new Error(`ef-migration takes one name: a capital letter, then up to 63 letters and digits (AddTaskDueDate). ${USAGE}.`);
    return { command, name: rest[0] };
  }
  if (command !== 'build' && command !== 'test') throw new Error(USAGE);
  const request = { command, project: null, filter: null };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--filter' && command === 'test' && request.filter === null && rest[i + 1] && !rest[i + 1].startsWith('-')) {
      request.filter = rest[++i];
      if (!TEST_FILTER.test(request.filter)) throw new Error('--filter takes up to 500 letters, digits, spaces and _.,+~=!&|()\\ characters. If a name has any other, such as a hyphen, match part of it with ~ instead.');
    } else if (request.project === null && isProjectPath(arg)) {
      request.project = arg;
    } else {
      throw new Error(`Argument ${i + 1} after ${command} isn't allowed. ${USAGE}. Other dotnet options can change what runs, so the wrapper doesn't take them.`);
    }
  }
  return request;
}

// `@file` is a response file that dotnet expands into options, so it isn't a project.
const isProjectPath = arg =>
  !/^[-@]/.test(arg) && !path.isAbsolute(arg) && !arg.split(/[\\/]/).includes('..');

/**
 * Refuses a project or C# file that isn't in the repo, before the container can read the name. dotnet
 * format would ignore a missing file and pass.
 */
export function checkPathsExist(repo, { project, files = [] }) {
  const paths = project ? [project] : files;
  const missing = paths.findIndex(file => !fs.existsSync(path.join(repo, file)));
  if (missing >= 0) throw new Error(`Path ${missing + 1} of ${paths.length} isn't in the repo. Check the spelling; paths start at the repo root.`);
}

export const COMMIT_SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const IMAGE = /^\s*FROM\s+(\S+\/dotnet\/sdk:(\S+?)@sha256:[0-9a-f]{64})\s+AS\s+build\s*$/im;

/** The SDK image: the Dockerfile's build stage, which must be pinned by digest to the global.json SDK. */
export function sdkImage(dockerfile, globalJson) {
  const match = IMAGE.exec(dockerfile ?? '');
  if (!match) throw new Error('The Dockerfile has no "FROM <registry>/dotnet/sdk:<tag>@sha256:<digest> AS build" stage, so there is no pinned SDK image to build in.');
  const version = JSON.parse(globalJson).sdk?.version;
  const [, image, tag] = match;
  if (!version || !(tag === version || tag.startsWith(`${version}-`))) {
    throw new Error(`The Dockerfile's SDK image is ${tag}, but global.json asks for ${version}. Bump them together.`);
  }
  return image;
}

/** The environment for git plumbing on the host: system and global config and replace refs ignored. */
export const plumbingEnvironment = () =>
  ({ PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1' });

/**
 * Reads a file as committed at `sha` with plumbing, so no filter, textconv or hook runs. System and
 * global config are ignored, and so are replace refs, which could swap in a different file.
 */
export function readAtCommit(repo, sha, file, run = spawnSync) {
  if (!COMMIT_SHA.test(sha)) throw new Error(`FACTORY_BASE_SHA must be a full commit SHA, not "${sha}".`);
  const result = run('git', ['-C', repo, 'cat-file', 'blob', `${sha}:${file}`], { encoding: 'utf8', env: plumbingEnvironment() });
  if (result.status !== 0) throw new Error(`Couldn't read ${file} at ${sha}: ${result.stderr.trim()}`);
  return result.stdout;
}

/** The dotnet command line inside the container. */
export function dotnetArguments({ command, project, filter }) {
  return [command, ...(project ? [project] : []), ...(filter ? ['--filter', filter] : [])];
}

// `dotnet format` of some C# files, as the format hook does on the host: whitespace, then code style
// when there is a solution (style needs one). Both run in one container, so packages restore once.
// The script is fixed; the solution and files reach it only as positional parameters.
export const FORMAT_SCRIPT = `set -eu
workspace=$1; shift
if [ "$workspace" = . ]; then exec dotnet format whitespace . --folder --include "$@"; fi
dotnet format whitespace "./$workspace" --include "$@"
dotnet format style "./$workspace" --include "$@"`;

/** sh arguments that run FORMAT_SCRIPT on `files`, in `solution` or, with none, the repo folder. */
export const formatArguments = (solution, files) => ['-c', FORMAT_SCRIPT, 'format', solution ?? '.', ...files];

/**
 * `docker run` arguments. Nothing from the host environment is passed: only the values set here.
 * The network stays on for NuGet restore.
 */
export function dockerArguments({ image, repo, uid, gid, name, entrypoint = 'dotnet', args }) {
  return [
    'run', '--rm', '--name', name,
    '--user', `${uid}:${gid}`,
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '1024',
    '--read-only', '--tmpfs', '/tmp:exec,size=4g',
    '-e', `HOME=${HOME}`,
    '-e', `DOTNET_CLI_HOME=${HOME}`,
    '-e', 'DOTNET_CLI_TELEMETRY_OPTOUT=1',
    '-e', 'DOTNET_NOLOGO=1',
    '-e', 'DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1',
    '-e', `NUGET_PACKAGES=${HOME}/.nuget/packages`,
    // --mount, unlike -v, fails on a missing source and can't be misread through a ':' in a path.
    '--mount', `type=bind,src=${repo},dst=/src`,
    '--mount', `type=bind,src=${path.join(repo, '.git')},dst=/src/.git,readonly`,
    '-w', '/src',
    '--entrypoint', entrypoint,
    image,
    ...args,
  ];
}

/** A guardrail file the wrapper trusts: from the base commit in CI, from the worktree locally. */
function loadTrusted(env, repo, file, read) {
  if (env.CI && !env.FACTORY_BASE_SHA) throw new Error(`FACTORY_BASE_SHA is empty, so ${file} would come from the worktree, which the agent can edit.`);
  return env.FACTORY_BASE_SHA ? read(repo, env.FACTORY_BASE_SHA, file) : fs.readFileSync(path.join(repo, file), 'utf8');
}

/** The image to use: from the base commit in CI, from the worktree locally. */
export function resolveImage(env, repo, read = readAtCommit) {
  return sdkImage(loadTrusted(env, repo, 'Dockerfile', read), loadTrusted(env, repo, 'global.json', read));
}

// The product names where its migrations live in .config/factory.json, a guardrail file read like the
// Dockerfile, so the caller gives only the migration's name.
export const FACTORY_CONFIG = '.config/factory.json';
export const TOOL_MANIFEST = '.config/dotnet-tools.json';

/** The EF settings from the factory config: three paths inside the repo, or an error saying what's missing. */
export function efSettings(configText) {
  let ef;
  try {
    ef = JSON.parse(configText)?.efMigrations;
  } catch (error) {
    throw new Error(`${FACTORY_CONFIG} isn't valid JSON (${error.message}).`);
  }
  for (const field of ['project', 'startupProject', 'outputDir']) {
    const value = ef?.[field];
    if (typeof value !== 'string' || value === '' || !isProjectPath(value)) {
      throw new Error(`${FACTORY_CONFIG} needs efMigrations.${field}: a path inside the repo${field === 'outputDir' ? ', relative to the project' : ''}.`);
    }
  }
  const projectFolder = /\.\w+proj$/i.test(ef.project) ? path.posix.dirname(ef.project) : ef.project;
  return { project: ef.project, startupProject: ef.startupProject, outputDir: ef.outputDir, migrations: path.posix.join(projectFolder, ef.outputDir) };
}

/**
 * dotnet ef runs the tool the worktree's manifest names, which the agent can edit, so in CI it must
 * match the base commit's: a changed manifest could put another package under the dotnet-ef name.
 * The CLI also reads a dotnet-tools.json at the repo root, which isn't a guardrail, so there must be none.
 */
export function checkToolManifest(env, repo, read = readAtCommit) {
  if (!env.FACTORY_BASE_SHA) return;
  // lstat, not exists: a link that dangles here (to /src/x) resolves in the container, where the repo is /src.
  if (fs.lstatSync(path.join(repo, 'dotnet-tools.json'), { throwIfNoEntry: false })) {
    throw new Error('The repo root has a dotnet-tools.json, which the dotnet CLI reads besides .config/dotnet-tools.json. Delete it; tools are pinned only in .config/dotnet-tools.json.');
  }
  const worktree = fs.readFileSync(path.join(repo, TOOL_MANIFEST), 'utf8');
  if (worktree !== read(repo, env.FACTORY_BASE_SHA, TOOL_MANIFEST)) {
    throw new Error(`${TOOL_MANIFEST} differs from the base commit's. It's a guardrail file: restore it with git checkout before adding a migration.`);
  }
}

// Restores the tools, scaffolds the migration, then formats the migrations folder as the format verb
// does (earlier migrations are already formatted; whether dotnet format touches the generated Designer
// and snapshot files depends on the product's generated_code setting, to be checked on the first run). The
// script is fixed; the paths, the name and the solution reach it only as positional parameters.
export const EF_MIGRATION_SCRIPT = `set -eu
project=$1 startup=$2 output=$3 name=$4 solution=$5 migrations=$6
dotnet tool restore
dotnet ef migrations add "$name" --project "./$project" --startup-project "./$startup" --output-dir "$output"
dotnet format whitespace "./$solution" --include "$migrations"
dotnet format style "./$solution" --include "$migrations"`;

/** sh arguments that run EF_MIGRATION_SCRIPT. */
export function efMigrationArguments(settings, name, solution) {
  if (!solution) throw new Error('ef-migration needs a solution at the repo root, to format the new migration in.');
  return ['-c', EF_MIGRATION_SCRIPT, 'ef-migration', settings.project, settings.startupProject, settings.outputDir, name, solution, settings.migrations];
}

/** The ef-migration container's arguments, from the trusted config and the base commit's tool manifest. */
export function efMigrationRequest(env, repo, name, read = readAtCommit) {
  const settings = efSettings(loadTrusted(env, repo, FACTORY_CONFIG, read));
  checkToolManifest(env, repo, read);
  return efMigrationArguments(settings, name, findSolution(repo));
}

const TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Removes every `.git` under the repo but its own (folders, gitfiles and links alike), and every
 * symbolic link outside its own `.git`. Code in the container can make either: host git runs the
 * commands a nested repo's config names when it looks inside, and a link lets a read that recurses
 * through the checkout (`grep -R`) reach any file on the host. Links are removed, never followed. A
 * folder the code locked (unreadable, unsearchable or read-only), here or inside a nested `.git`, is
 * given its owner's full access first; the caller owns it, and git doesn't track folder modes.
 * Anything that still can't be searched or removed is reported, never skipped: the run fails, and
 * the tree may still hold it.
 * Returns { removed, links, unchecked }, all repo-relative paths.
 */
export function removeNestedReposAndLinks(repo) {
  const removed = [];
  const links = [];
  const unchecked = [];
  const relative = full => path.relative(repo, full);
  // Gives a folder its owner's read, write and search access, so its entries can be listed and removed.
  const unlock = directory => {
    const { mode } = fs.lstatSync(directory);
    if ((mode & 0o700) !== 0o700) fs.chmodSync(directory, mode | 0o700);
  };
  const unlockTree = directory => {
    unlock(directory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) unlockTree(path.join(directory, entry.name));
    }
  };
  const list = directory => {
    try {
      unlock(directory);
      return fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      unchecked.push(relative(directory));
      return [];
    }
  };
  const visit = (directory, top) => {
    for (const entry of list(directory)) {
      const full = path.join(directory, entry.name);
      if (entry.name.toLowerCase() === '.git') {
        if (top && entry.name === '.git') continue;
        try {
          if (entry.isDirectory()) unlockTree(full);
          fs.rmSync(full, { recursive: true, force: true });
          removed.push(relative(full));
        } catch {
          unchecked.push(relative(full));
        }
      } else if (entry.isSymbolicLink()) {
        try {
          fs.unlinkSync(full);
          links.push(relative(full));
        } catch {
          unchecked.push(relative(full));
        }
      } else if (entry.isDirectory()) {
        visit(full, false);
      }
    }
  };
  visit(repo, true);
  return { removed: removed.sort(), links: links.sort(), unchecked: unchecked.sort() };
}

/**
 * Runs the container, with the terminal attached or, with `capture`, its output collected into
 * `output`. Returns { passed, lines, output }. `env` is Docker's own environment; nothing from it
 * reaches the container. The container is
 * named and always removed, even after a timeout, so it can't keep writing to the worktree while
 * later steps read it. The timeout sends SIGKILL to the docker CLI: it would pass a SIGTERM on to the
 * container and keep waiting, so code that ignores SIGTERM would hold it forever. (A SIGKILL of this
 * process skips the clean-up: the workflow must check that no `factory-dotnet-` container is running
 * before the work leaves the job.)
 */
// The format hook's containers, which the guard leaves alone on the commit the hook formats beside it.
export const FORMAT_HOOK_CONTAINER = 'factory-dotnet-format-hook-';

export function runInContainer({ image, repo, entrypoint, args, run = spawnSync, timeout = TIMEOUT_MS, capture = false, env, namePrefix = 'factory-dotnet-' }) {
  if (!fs.statSync(path.join(repo, '.git'), { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${repo} has no .git folder to mount read-only.`);
  }
  const name = `${namePrefix}${process.pid}-${Date.now()}`;
  let result;
  let nested;
  try {
    const io = capture ? { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 } : { stdio: 'inherit' };
    result = run('docker', dockerArguments({ image, repo, uid: process.getuid(), gid: process.getgid(), name, entrypoint, args }), { ...io, timeout, killSignal: 'SIGKILL', ...(env ? { env } : {}) });
  } finally {
    run('docker', ['rm', '--force', name], { stdio: 'ignore', timeout: 30000 });
    // Before anything can throw: code that floods the output or kills Docker mustn't skip it.
    nested = removeNestedReposAndLinks(repo);
  }
  const output = capture ? `${result.stdout ?? ''}${result.stderr ?? ''}` : '';
  if (result.error && result.error.code !== 'ETIMEDOUT') throw new Error(`Docker couldn't start: ${result.error.message}`);
  const outcome = result.error
    ? { passed: false, lines: [`dotnet ran for over ${Math.round(timeout / 1000)} seconds, so it was stopped.`], output }
    : { passed: result.status === 0, lines: result.status === 0 ? [] : [`dotnet exited with ${result.status ?? result.signal}.`], output };
  const lines = [...outcome.lines];
  if (nested.removed.length > 0) lines.push(`The run created git repositories inside the repo (${nested.removed.join(', ')}), which host git could run code from. They were removed; don't create them.`);
  if (nested.links.length > 0) lines.push(`The run created symbolic links in the repo (${nested.links.join(', ')}), which let a read leave the checkout. They were removed; don't create them.`);
  if (nested.unchecked.length > 0) lines.push(`Couldn't check or remove ${nested.unchecked.join(', ')} for git repositories or links. Make them readable and removable.`);
  return lines.length === outcome.lines.length ? outcome : { passed: false, lines, output };
}

// What a failed docker call said: its error, its stderr, or its exit status.
const why = result => result.error?.message ?? ((result.stderr || '').trim() || `exit ${result.status}`);

/**
 * Removes any `factory-dotnet-` container an earlier, killed run left behind, but those whose name starts
 * with except. Returns the names it removed, and a problem when docker couldn't list or remove them, for
 * callers that fail closed.
 */
export function removeLeftoverContainers({ run = spawnSync, env, timeout = 30000, except = null } = {}) {
  const options = { encoding: 'utf8', timeout, ...(env ? { env } : {}) };
  const listed = run('docker', ['ps', '--all', '--filter', 'name=^factory-dotnet-', '--format', '{{.Names}}'], options);
  if (listed.error || listed.status !== 0) return { removed: [], problem: `docker couldn't list containers (${why(listed)})` };
  const ids = (listed.stdout ?? '').split('\n').map(name => name.trim()).filter(name => name && !(except && name.startsWith(except)));
  if (ids.length === 0) return { removed: [], problem: null };
  const removed = run('docker', ['rm', '--force', ...ids], options);
  if (removed.error || removed.status !== 0) return { removed: [], problem: `docker couldn't remove containers ${ids.join(', ')} (${why(removed)})` };
  return { removed: ids, problem: null };
}

await runIfMain(import.meta.url, env => {
  const request = parseRequest(process.argv.slice(2));
  const repo = path.resolve(env.FACTORY_REPO || '.');
  checkPathsExist(repo, request);
  const image = resolveImage(env, repo);
  if (request.command === 'format') return runInContainer({ image, repo, entrypoint: 'sh', args: formatArguments(findSolution(repo), request.files) });
  if (request.command === 'ef-migration') return runInContainer({ image, repo, entrypoint: 'sh', args: efMigrationRequest(env, repo, request.name) });
  return runInContainer({ image, repo, args: dotnetArguments(request) });
});
