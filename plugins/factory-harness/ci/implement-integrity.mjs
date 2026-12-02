// Checks that the implementer left nothing behind that a later step running host git, with the App's
// token in reach, would act on. The guard and the deny rules keep the agent out of `.git`, and the
// build container mounts it read-only; this is the backstop for both.
//
// `snapshot`, before the agent starts, records a hash of the parts of `.git` that change what git
// runs or which commits it sees: the config, hooks, info (grafts, attributes, excludes), the shallow
// list and the object alternates. `verify`, after the agent and after the test run, fails if that
// hash changed, or if a build container is still running: one the wrapper didn't clean up could still
// be writing to the checkout.
//
// Usage: node implement-integrity.mjs snapshot|verify
// Environment: FACTORY_REPO (absolute); GITHUB_OUTPUT for snapshot (writes git-state=<hash>);
// GIT_STATE_BEFORE for verify.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { runIfMain } from './lib/pull-request.mjs';

export const WATCHED = [
  'config', 'config.worktree', 'commondir', 'shallow', 'hooks', 'info',
  'objects/info/alternates', 'objects/info/http-alternates',
];

// One line per path: what it is, with a symlink's target or a file's mode and content hash. A folder
// lists its children in order, so an added, removed or changed file anywhere under it shows.
function describe(gitDir, relative, lines) {
  const full = path.join(gitDir, relative);
  let stat;
  try {
    stat = fs.lstatSync(full);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    lines.push(`${relative} missing`);
    return;
  }
  if (stat.isSymbolicLink()) {
    lines.push(`${relative} link ${fs.readlinkSync(full)}`);
  } else if (stat.isDirectory()) {
    lines.push(`${relative} folder`);
    for (const name of fs.readdirSync(full).sort()) describe(gitDir, path.join(relative, name), lines);
  } else if (stat.isFile()) {
    const digest = createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    lines.push(`${relative} file ${(stat.mode & 0o7777).toString(8)} ${digest}`);
  } else {
    lines.push(`${relative} other ${stat.mode.toString(8)}`);
  }
}

/** The hash of every watched part of the repo's `.git`. */
export function gitStateHash(repo) {
  // .git itself first: a symlinked .git would otherwise be hashed through the link.
  const lines = [`.git ${fs.lstatSync(path.join(repo, '.git')).isSymbolicLink() ? 'link' : 'folder'}`];
  for (const relative of WATCHED) describe(path.join(repo, '.git'), relative, lines);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

/** Ids of running build containers. */
export function runningBuildContainers(run = spawnSync) {
  const result = run('docker', ['ps', '--quiet', '--filter', 'name=^factory-dotnet-'], { encoding: 'utf8', timeout: 30000 });
  if (result.status !== 0 || result.error) throw new Error(`docker ps failed: ${(result.stderr ?? '').trim() || result.error?.message}`);
  return result.stdout.split('\n').filter(Boolean);
}

/** The problems found after the agent, or none. */
export function verify({ repo, before, run = spawnSync }) {
  const problems = [];
  if (!/^[0-9a-f]{64}$/.test(before ?? '')) throw new Error('GIT_STATE_BEFORE must be the hash the snapshot wrote.');
  if (gitStateHash(repo) !== before) problems.push('the checkout\'s git config, hooks, info, shallow list or alternates changed during the run');
  const containers = runningBuildContainers(run);
  if (containers.length > 0) problems.push(`${containers.length} build container(s) were still running`);
  return problems;
}

await runIfMain(import.meta.url, env => {
  const [command] = process.argv.slice(2);
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be the absolute path of the checkout.');
  if (command === 'snapshot') {
    fs.appendFileSync(env.GITHUB_OUTPUT, `git-state=${gitStateHash(env.FACTORY_REPO)}\n`);
    return { passed: true, lines: ['Recorded the checkout\'s git state.'] };
  }
  if (command !== 'verify') throw new Error('Usage: implement-integrity.mjs snapshot|verify');
  const problems = verify({ repo: env.FACTORY_REPO, before: env.GIT_STATE_BEFORE });
  return problems.length === 0
    ? { passed: true, lines: ['The checkout\'s git state is unchanged and no build container is running.'] }
    : { passed: false, lines: problems.map(problem => `::error::Nothing will be pushed: ${problem}.`) };
});
