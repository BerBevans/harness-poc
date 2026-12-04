import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DOCKER_TIMEOUT_MS, sweepBeforeCall } from '../lib/container-sweep.mjs';
import { FORMAT_HOOK_CONTAINER } from '../../ci/dotnet.mjs';
import { formatsAlongside } from '../guard.mjs';

const factory = { FACTORY_DOTNET: 'container', CLAUDE_PROJECT_DIR: '/work/repo' };
const clean = { removed: [], links: [], unchecked: [] };
const fakes = ({ containers = { removed: [], problem: null }, found = clean } = {}) => {
  const calls = [];
  return {
    calls,
    removeContainers: options => { calls.push(['containers', options]); return containers; },
    removeInRepo: repo => { calls.push(['repo', repo]); return found; },
  };
};

test('outside a factory run nothing is swept', () => {
  const deps = fakes();
  assert.equal(sweepBeforeCall({ CLAUDE_PROJECT_DIR: '/work/repo' }, deps), null);
  assert.deepEqual(deps.calls, []);
});

test('with nothing left behind the call goes ahead, after both the containers and the repo were swept', () => {
  const deps = fakes();
  assert.equal(sweepBeforeCall(factory, deps), null);
  assert.deepEqual(deps.calls.map(([what]) => what), ['containers', 'repo']);
  assert.equal(deps.calls[1][1], '/work/repo');
  assert.ok(deps.calls[0][1].timeout < 10000, 'docker answers inside the guard hook\'s 10 seconds');
});

test('a container still running, or links, repos or places it left, block the call and are named', () => {
  for (const [deps, expected] of [
    [fakes({ containers: { removed: ['factory-dotnet-9-1'], problem: null } }), /a build container was still running \(factory-dotnet-9-1\), so it was removed/],
    [fakes({ found: { ...clean, links: ['obj/etc'] } }), /symbolic links in the repo \(obj\/etc\)/],
    [fakes({ found: { ...clean, removed: ['x/.git'] } }), /git repositories inside the repo \(x\/\.git\)/],
    [fakes({ found: { ...clean, unchecked: ['locked'] } }), /locked couldn't be checked or removed/],
  ]) {
    assert.match(sweepBeforeCall({ ...factory, FACTORY_ISSUE: '35' }, deps) ?? '', expected);
    assert.match(sweepBeforeCall({ ...factory, FACTORY_ISSUE: '35' }, deps), /Run the build again in the foreground.*comment on issue #35/);
  }
});

test('a docker that can\'t answer, or no CLAUDE_PROJECT_DIR, blocks the call before the repo is read', () => {
  const deps = fakes({ containers: { removed: [], problem: "docker couldn't list containers (permission denied)" } });
  assert.match(sweepBeforeCall(factory, deps), /no build container may run while the agent works, and docker couldn't list containers \(permission denied\)/);
  assert.deepEqual(deps.calls.map(([what]) => what), ['containers']);
  const unnamed = fakes();
  assert.match(sweepBeforeCall({ FACTORY_DOTNET: 'container' }, unnamed), /CLAUDE_PROJECT_DIR, which names it, isn't set/);
  assert.deepEqual(unnamed.calls, []);
});

test('on a commit the format hook formats, only its own containers are kept', () => {
  const deps = fakes();
  assert.equal(sweepBeforeCall(factory, { ...deps, formatsAlongside: true }), null);
  assert.deepEqual(deps.calls.map(([what]) => what), ['containers', 'repo']);
  assert.equal(deps.calls[0][1].except, FORMAT_HOOK_CONTAINER);
  const other = fakes();
  sweepBeforeCall(factory, other);
  assert.equal(other.calls[0][1].except, null);
});

test('two docker calls, the guard\'s 5-second git call and room for the walk fit in the guard hook\'s timeout', () => {
  const hooks = JSON.parse(fs.readFileSync(new URL('../hooks.json', import.meta.url), 'utf8'));
  const guard = hooks.hooks.PreToolUse.flatMap(entry => entry.hooks).find(hook => hook.args.some(arg => arg.endsWith('/guard.mjs')));
  assert.ok(2 * DOCKER_TIMEOUT_MS + 5000 + 2000 < guard.timeout * 1000, `${guard.timeout} s`);
});

test('the guard counts a call as formatted alongside only when it commits', () => {
  const bash = command => ({ tool_name: 'Bash', tool_input: { command }, cwd: '/work/repo' });
  assert.equal(formatsAlongside(bash('git add . && git commit -m x')), true);
  assert.equal(formatsAlongside(bash('git commit -m x; cat README.md')), true);
  assert.equal(formatsAlongside(bash('git status')), false);
  assert.equal(formatsAlongside(bash('echo "unclosed')), false);
  assert.equal(formatsAlongside({ tool_name: 'Read', tool_input: { file_path: '/work/repo/x' } }), false);
});
