// Comments on a test agent's PR in the private holdout repo with how its tests did against the
// product's main. Failures are expected there, because the feature isn't built yet, so they don't fail
// this step. No results at all does: the tests didn't compile or never ran.
//
// Usage: node holdout-report.mjs <test results folder>
// Environment: GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (pull requests write), PR_NUMBER,
// PRODUCT_COMMIT.

import { holdoutRepo } from './lib/holdout-repo.mjs';
import { runIfMain } from './lib/pull-request.mjs';
import { readResults } from './test-results.mjs';

const oneLine = text => text.replace(/`/g, '\'').replace(/\s+/g, ' ').trim();
const shortName = name => oneLine(name.replace(/^.*?\.Issue\d+Tests\./, ''));

/** The comment, from results as test-results.mjs reads them. */
export function reportComment(results, commit) {
  const passed = results.filter(result => result.outcome === 'Passed');
  const others = results.filter(result => result.outcome !== 'Passed');
  return [
    `These tests ran against the product's \`main\` (${commit.slice(0, 7)}), which may not have the feature yet.`, '',
    `**Didn't pass: ${others.length}.** Check each failed because the feature is missing, not because the test is wrong. Nothing after the step that failed has been tried.`, '',
    ...others.map(({ name, outcome, message }) => `- \`${shortName(name)}\`: \`${oneLine(message) || outcome || 'no outcome'}\``), '',
    `**Already pass: ${passed.length}.** Check each could still fail if the feature were built wrongly.`, '',
    ...passed.map(({ name }) => `- \`${shortName(name)}\``), '',
  ].join('\n');
}

export async function run({ results, env, fetchImpl = fetch }) {
  if (!/^[1-9]\d*$/.test(env.PR_NUMBER ?? '')) throw new Error(`PR_NUMBER must be a pull request number, not "${env.PR_NUMBER}".`);
  if (!/^[0-9a-f]{40}$/.test(env.PRODUCT_COMMIT ?? '')) throw new Error('PRODUCT_COMMIT must be a full commit SHA.');
  const ran = results.length > 0;
  const body = ran ? reportComment(results, env.PRODUCT_COMMIT)
    : 'These tests produced no results: they didn\'t compile, the sign-in tests failed first, or the app didn\'t start. The reason is in the latest Holdouts run for this branch.';
  await holdoutRepo({ env, fetchImpl }).send('POST', `issues/${env.PR_NUMBER}/comments`, { body });
  return { passed: ran, lines: [ran ? `Reported ${results.length} results.` : '::error::There were no test results to report.'] };
}

await runIfMain(import.meta.url, env => {
  const [resultsDir] = process.argv.slice(2);
  if (!resultsDir) throw new Error('Usage: holdout-report.mjs <test results folder>');
  return run({ results: readResults(resultsDir), env });
});
