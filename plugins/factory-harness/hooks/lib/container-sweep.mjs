// Before every tool call in a factory run: removes any build container still running and the links and
// nested repos in the worktree. The wrapper does both in its own clean-up, but a wrapper killed first (a
// Bash timeout, say) skips it, and a container whose code ignores SIGTERM then keeps writing while the
// agent reads. On a git commit the containers are left alone: the format hook, which runs beside the
// guard, builds in one then. The walk still runs, and the next call removes any container left. Docker and the walk cost tens of milliseconds, so it runs on every call rather than on a
// marker the agent could delete. It fails closed: a call goes ahead only once both have run clean.

import { removeLeftoverContainers, removeNestedReposAndLinks } from '../../ci/dotnet.mjs';
import { dockerEnvironment, inContainer } from './dotnet.mjs';
import { nextStepAfterBlock } from './next-step.mjs';

const DOCKER_TIMEOUT_MS = 4000;

/**
 * Returns a denial reason, or null to let the call go ahead. Does nothing outside a factory run.
 * formatsAlongside: the call is a git commit, which the format hook formats in a container meanwhile.
 */
export function sweepBeforeCall(env, { formatsAlongside = false, removeContainers = removeLeftoverContainers, removeInRepo = removeNestedReposAndLinks } = {}) {
  if (!inContainer(env)) return null;
  const block = what => `Blocked: ${what} ${nextStepAfterBlock(env)}`;
  const repo = env.CLAUDE_PROJECT_DIR;
  if (!repo) return block("in a factory run the guard sweeps the checkout before every call, and CLAUDE_PROJECT_DIR, which names it, isn't set.");
  const containers = formatsAlongside ? { removed: [], problem: null } : removeContainers({ env: dockerEnvironment(env), timeout: DOCKER_TIMEOUT_MS });
  if (containers.problem) return block(`in a factory run no build container may run while the agent works, and ${containers.problem}.`);
  const found = removeInRepo(repo);
  const lines = [
    containers.removed.length > 0 ? `a build container was still running (${containers.removed.join(', ')}), so it was removed` : null,
    found.removed.length > 0 ? `the build left git repositories inside the repo (${found.removed.join(', ')}), which were removed` : null,
    found.links.length > 0 ? `the build left symbolic links in the repo (${found.links.join(', ')}), which let a read leave the checkout; they were removed` : null,
    found.unchecked.length > 0 ? `${found.unchecked.join(', ')} couldn't be checked or removed for git repositories or links` : null,
  ].filter(Boolean);
  // A container removed with nothing left behind is reported too: the build it ran was cut short.
  return lines.length > 0 ? block(`before this call, ${lines.join('; ')}. Run the build again in the foreground and don't create links or repos.`) : null;
}
