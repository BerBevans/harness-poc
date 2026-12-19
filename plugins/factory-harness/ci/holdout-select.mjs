// Decides which tests a holdout run for one product issue includes. It runs in the private holdout repo.
//
// It fails unless the issue's scenarios are approved and its tests were written from them as they are now, or
// the owner approved having none. It takes a file on main as approved, so nothing but the owner may be
// able to write to main there.
//
// Usage: node holdout-select.mjs, from the holdout repo's checkout
// Environment: ISSUE_NUMBER, TEST_PROJECT (the test project's folder), GITHUB_OUTPUT, which gets
// filter=<a dotnet test filter>, or an empty filter when there are none to run.

import fs from 'node:fs';
import { blobSha, hasNoHoldouts, scenariosPath, testClass, testPath, versionMark } from './lib/holdout-files.mjs';
import { runIfMain } from './lib/pull-request.mjs';

const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

/** Returns { passed, lines }, with a filter when it passed. */
export function select(env, readFile = read) {
  const issue = env.ISSUE_NUMBER;
  if (!/^[1-9]\d*$/.test(issue ?? '')) throw new Error(`ISSUE_NUMBER must be an issue number, not "${issue}".`);
  if (!env.TEST_PROJECT) throw new Error('TEST_PROJECT is empty.');
  const failed = problem => ({ passed: false, lines: [`::error::${problem}`] });

  const scenarios = readFile(scenariosPath(issue));
  if (scenarios === null) return failed(`Issue ${issue} has no approved holdouts: ${scenariosPath(issue)} isn't here.`);
  if (hasNoHoldouts(scenarios)) return { passed: true, filter: '', lines: [`The owner approved having no holdouts for issue ${issue}.`] };

  const file = testPath(env.TEST_PROJECT, issue);
  const tests = readFile(file);
  if (tests === null) return failed(`Issue ${issue}'s scenarios are approved, but their tests aren't: ${file} isn't here.`);
  if (tests.split(/\r?\n/, 1)[0] !== versionMark(issue, blobSha(scenarios))) {
    return failed(`${file} wasn't written from the current ${scenariosPath(issue)}. Merge the test agent's newest PR for it, or run that workflow again.`);
  }
  // The dots keep issue 5 from matching issue 55.
  return { passed: true, filter: `FullyQualifiedName~.${testClass(issue)}.`, lines: [`Running issue ${issue}'s holdouts.`] };
}

await runIfMain(import.meta.url, env => {
  const result = select(env);
  if (result.passed && env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `filter=${result.filter}\n`);
  return result;
});
