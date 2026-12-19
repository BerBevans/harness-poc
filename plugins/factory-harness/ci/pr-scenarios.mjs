// Checks the implementer's PR description as implement-plan.mjs will: every line of its Scenarios list
// must cite a test method that exists. It reads `.factory/run/pr.md` and the test files in the worktree,
// committed or not, so the agent can fix a citation before it ends `done`. The answer is advice: the
// plan step checks the committed head.
//
// Usage: node pr-scenarios.mjs
// Environment: FACTORY_REPO (required).

import fs from 'node:fs';
import path from 'node:path';
import { runIfMain } from './lib/pull-request.mjs';
import { citationProblems, testMethodNames } from './lib/scenario-citations.mjs';

export function checkScenarios(repo) {
  const file = path.join(repo, '.factory/run/pr.md');
  if (!fs.existsSync(file)) return { passed: false, lines: ['.factory/run/pr.md doesn\'t exist yet.'] };
  const problems = citationProblems(fs.readFileSync(file, 'utf8'), testMethodNames(repo));
  return problems.length === 0
    ? { passed: true, lines: ['Every Scenarios line cites a test method that exists.'] }
    : { passed: false, lines: problems.map(problem => `${problem[0].toUpperCase()}${problem.slice(1)}.`) };
}

await runIfMain(import.meta.url, env => {
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be the absolute path of the checkout.');
  return checkScenarios(env.FACTORY_REPO);
});
