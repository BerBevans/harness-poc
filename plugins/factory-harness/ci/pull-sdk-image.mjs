// Pulls the pinned SDK image before the agent starts, so the first build, or the first Stop hook with
// its fixed time budget, doesn't spend that time pulling. The pin is read from the trusted commit, as
// the build wrapper reads it.
//
// Usage: node pull-sdk-image.mjs
// Environment: FACTORY_REPO (absolute), FACTORY_BASE_SHA (the trusted commit), CI.

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { resolveImage } from './dotnet.mjs';
import { runIfMain } from './lib/pull-request.mjs';

await runIfMain(import.meta.url, env => {
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be the absolute path of the checkout.');
  const image = resolveImage(env, env.FACTORY_REPO);
  const result = spawnSync('docker', ['pull', '--quiet', image], { encoding: 'utf8', timeout: 10 * 60 * 1000 });
  if (result.status !== 0 || result.error) throw new Error(`docker pull ${image} failed: ${(result.stderr ?? '').trim() || result.error?.message}`);
  return { passed: true, lines: [`Pulled ${image}.`] };
});
