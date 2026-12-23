// Decides which tests a holdout run for one product issue includes. It runs in the private holdout repo.
//
// It fails unless the issue's scenarios are approved and its tests were written from them as they are now, or
// the owner approved having none. It takes a file on main as approved, so nothing but the owner may be
// able to write to main there.
//
// Given the product repo, it also names the shipped issues, whose tests run again so a later PR can't break
// them unseen. An issue has shipped when it's closed as completed. Approved scenarios for one need tests
// that match, as the PR's own do.
//
// Usage: node holdout-select.mjs, from the holdout repo's checkout
// Environment: ISSUE_NUMBER, TEST_PROJECT (the test project's folder), GITHUB_OUTPUT, which gets
// filter=<a dotnet test filter>, or an empty filter when there are none to run; for the shipped issues,
// PRODUCT_REPOSITORY (public, owner/name), GITHUB_API_URL and GITHUB_TOKEN, and the output is
// shipped=<class names, separated by spaces>.

import fs from 'node:fs';
import { blobSha, hasNoHoldouts, scenariosPath, testClass, testPath, versionMark } from './lib/holdout-files.mjs';
import { getJson, runIfMain } from './lib/pull-request.mjs';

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

const listScenarios = () => (fs.existsSync('scenarios') ? fs.readdirSync('scenarios') : []);

/**
 * The test classes of every shipped issue but the PR's own. Resolves to { passed, lines }, with classes when it
 * passed. An issue whose state can't be read throws, so its tests are never dropped unnoticed.
 */
export async function selectShipped(env, { readFile = read, scenarioFiles = listScenarios, fetchImpl = fetch } = {}) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.PRODUCT_REPOSITORY ?? '')) throw new Error('PRODUCT_REPOSITORY must be owner/name.');
  const issues = scenarioFiles().flatMap(name => /^issue-([1-9]\d*)\.md$/.exec(name)?.[1] ?? [])
    .filter(issue => issue !== env.ISSUE_NUMBER).sort((a, b) => a - b);
  const classes = [];
  const lines = [];
  for (const issue of issues) {
    const { state, state_reason: reason } = await getJson(`${env.GITHUB_API_URL}/repos/${env.PRODUCT_REPOSITORY}/issues/${issue}`, env.GITHUB_TOKEN, fetchImpl);
    if (state !== 'closed' || reason !== 'completed') {
      lines.push(`Leaving out issue ${issue}, which hasn't shipped: it's ${state}${reason ? ` (${reason})` : ''}.`);
      continue;
    }
    const chosen = select({ ...env, ISSUE_NUMBER: issue }, readFile);
    if (!chosen.passed) return { passed: false, lines: [...lines, ...chosen.lines] };
    if (chosen.filter) classes.push(testClass(issue));
    lines.push(chosen.filter ? `Running shipped issue ${issue}'s holdouts again.` : `Shipped issue ${issue} has no holdouts, as the owner approved.`);
  }
  return { passed: true, classes, lines };
}

await runIfMain(import.meta.url, async env => {
  const result = select(env);
  if (!result.passed) return result;
  const shipped = env.PRODUCT_REPOSITORY ? await selectShipped(env) : { passed: true, classes: [], lines: [] };
  if (shipped.passed && env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `filter=${result.filter}\nshipped=${shipped.classes.join(' ')}\n`);
  return { passed: shipped.passed, lines: [...result.lines, ...shipped.lines] };
});
