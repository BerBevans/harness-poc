// Checks the reviewer's findings and keeps them, in the advise phase, where only the owner's
// session collects them: the job summary and an artifact, never the PR. Shown on the PR, they would
// anchor the owner's own review, and the comparison between the two is the evidence for the
// reviewer's next phase.
//
// Usage: node review-post.mjs <run folder> <artifact folder>
// Environment: AGENT_OUTCOME (the agent step's outcome), PR_NUMBER, ISSUE_NUMBER, GITHUB_SHA (the
// merge commit reviewed), SECRET_VALUES (as for spec-post.mjs), GITHUB_STEP_SUMMARY.

import fs from 'node:fs';
import path from 'node:path';
import { runIfMain } from './lib/pull-request.mjs';
import { findSecrets, knownSecrets } from './spec-post.mjs';

export const SEVERITIES = ['blocking', 'should-fix', 'nit'];
export const AREAS = ['security', 'correctness', 'tests', 'compatibility', 'spec', 'design', 'readability'];
export const NO_FINDINGS = 'No findings.';
const AGENT_FILES = ['input.md', 'review.md'];
const MAX_REVIEW = 20000;
// A finding starts "1. [blocking, tests] path:line - what's wrong"; the place is optional.
const NUMBERED = /^\d+\.\s/;
const FINDING = new RegExp(`^\\d+\\. \\[(${SEVERITIES.join('|')}), (${AREAS.join('|')})\\] \\S`);

/** Reads and checks the findings. Returns { problem } or { review, counts }. */
export function readReview(dir, secretValues) {
  const present = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  // Problems never quote what the agent wrote: they're shown without the secret scan.
  if (present.some(name => !AGENT_FILES.includes(name))) return { problem: 'it wrote files it shouldn\'t have' };
  if (!present.includes('review.md')) return { problem: 'it didn\'t write review.md' };

  const review = fs.readFileSync(path.join(dir, 'review.md'), 'utf8').trim();
  if (!review || review.length > MAX_REVIEW) return { problem: `review.md is empty or over ${MAX_REVIEW} characters` };
  const numbered = review.split('\n').filter(line => NUMBERED.test(line));
  const malformed = numbered.findIndex(line => !FINDING.test(line));
  if (malformed >= 0) return { problem: `finding ${malformed + 1} doesn't start with a severity and an area in brackets` };
  if (numbered.length === 0 && review !== NO_FINDINGS) return { problem: `review.md has no numbered findings and isn't "${NO_FINDINGS}"` };
  if (numbered.length > 0 && review.includes(NO_FINDINGS)) return { problem: `review.md has findings and says "${NO_FINDINGS}"` };

  const secrets = findSecrets(review, secretValues);
  if (secrets.length > 0) return { problem: `its findings looked like they held ${[...new Set(secrets)].join(' and ')}, so they weren't kept` };
  const counts = Object.fromEntries(SEVERITIES.map(severity => [severity, numbered.filter(line => FINDING.exec(line)[1] === severity).length]));
  return { review, counts };
}

/** Checks the findings and keeps them. Resolves to { passed, lines }. */
export async function run({ dir, artifactDir, env }) {
  for (const name of ['PR_NUMBER', 'ISSUE_NUMBER']) {
    if (!/^\d+$/.test(env[name] ?? '')) throw new Error(`${name} must be a number, not "${env[name]}".`);
  }
  const heading = `## Reviewer's findings on PR #${env.PR_NUMBER} (issue #${env.ISSUE_NUMBER}) at ${env.GITHUB_SHA}`;
  const result = env.AGENT_OUTCOME === 'success'
    ? readReview(dir, knownSecrets(env.SECRET_VALUES))
    : { problem: 'the agent run failed or reached its turn cap' };
  const summary = text => env.GITHUB_STEP_SUMMARY && fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${heading}\n\n${text}\n`);

  if (result.problem) {
    summary(`The review didn't finish: ${result.problem}.`);
    return { passed: false, lines: [`::error::The review didn't finish: ${result.problem}.`] };
  }
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, 'review.md'), `${result.review}\n`);
  const record = { pr: Number(env.PR_NUMBER), issue: Number(env.ISSUE_NUMBER), mergeSha: env.GITHUB_SHA, counts: result.counts };
  fs.writeFileSync(path.join(artifactDir, 'review.json'), `${JSON.stringify(record, null, 2)}\n`);
  summary(result.review);
  const total = Object.values(result.counts).reduce((sum, count) => sum + count, 0);
  const detail = SEVERITIES.map(severity => `${result.counts[severity]} ${severity}`).join(', ');
  return { passed: true, lines: [total === 0 ? 'The reviewer found nothing.' : `The reviewer made ${total} finding${total === 1 ? '' : 's'}: ${detail}.`] };
}

await runIfMain(import.meta.url, env => {
  const [dir, artifactDir] = process.argv.slice(2);
  if (!dir || !artifactDir) throw new Error('Usage: review-post.mjs <run folder> <artifact folder>');
  return run({ dir, artifactDir, env });
});
