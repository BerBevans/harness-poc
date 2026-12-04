// Before every tool call in a factory run: removes any build container still running and the links and
// nested repos in the worktree. The wrapper does both in its own clean-up, but a wrapper killed first (a
// Bash timeout, say) skips it, and a container whose code ignores SIGTERM then keeps writing while the
// agent reads. On a git commit the format hook, which runs beside the guard, builds in a container of its
// own, named apart (FORMAT_HOOK_CONTAINER) and kept; any other is removed. Its budget ends it before the
// hook's own timeout, so it can't outlive the call. The Stop hook sweeps too, before its host git calls. Docker and the walk cost tens of milliseconds, so it runs on every call rather than on a
// marker the agent could delete. It fails closed: a call goes ahead only once both have run clean.

import { FORMAT_HOOK_CONTAINER, removeLeftoverContainers, removeNestedReposAndLinks } from '../../ci/dotnet.mjs';
import { dockerEnvironment, inContainer } from './dotnet.mjs';
import { nextStepAfterBlock } from './next-step.mjs';

// Each docker call's limit. Two of them, the walk and the rules fit in the guard hook's timeout (a test checks).
export const DOCKER_TIMEOUT_MS = 4000;

/**
 * Returns a denial reason, or null to let the call go ahead. Does nothing outside a factory run.
 * formatsAlongside: the call is a git commit, which the format hook formats in its own container meanwhile.
 */
export function sweepBeforeCall(env, { formatsAlongside = false, removeContainers = removeLeftoverContainers, removeInRepo = removeNestedReposAndLinks } = {}) {
  if (!inContainer(env)) return null;
  const block = what => `Blocked: ${what} ${nextStepAfterBlock(env)}`;
  const repo = env.CLAUDE_PROJECT_DIR;
  if (!repo) return block("in a factory run the guard sweeps the checkout before every call, and CLAUDE_PROJECT_DIR, which names it, isn't set.");
  const containers = removeContainers({ env: dockerEnvironment(env), timeout: DOCKER_TIMEOUT_MS, except: formatsAlongside ? FORMAT_HOOK_CONTAINER : null });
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
