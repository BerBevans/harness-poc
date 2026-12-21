// Checks the reviewer's findings and keeps them, in the advise phase, where only the owner's
// session collects them: the job summary and an artifact, never the PR. Shown on the PR, they would
// anchor the owner's own review, and the comparison between the two is the evidence for the
// reviewer's next phase.
//
// Usage: node review-post.mjs <run folder> <artifact folder>
// Environment: AGENT_OUTCOME (the agent step's outcome), PR_NUMBER, ISSUE_NUMBER, GITHUB_SHA (the
// merge commit reviewed), HEAD_SHA (the PR's head, which the owner's review comments attach to),
// BASE_SHA (the merge commit's first parent), SECRET_VALUES, TRANSCRIPT_KEPT and TRANSCRIPT_KEY (as
// for spec-post.mjs), GITHUB_STEP_SUMMARY.

import fs from 'node:fs';
import path from 'node:path';
import { runIfMain } from './lib/pull-request.mjs';
import { findSecrets, knownSecrets } from './spec-post.mjs';
import { withTranscriptNote } from './lib/transcript.mjs';

export const SEVERITIES = ['blocking', 'should-fix', 'nit'];
export const AREAS = ['security', 'correctness', 'tests', 'compatibility', 'spec', 'design', 'readability'];
export const NO_FINDINGS = 'No findings.';
const AGENT_FILES = ['input.md', 'working.md', 'review.md'];
const MAX_REVIEW = 20000;
const MAX_WORKING = 60000;
// A finding starts "1. [blocking, tests] path:line - what's wrong"; the place is optional.
const NUMBERED = /^\d+\.\s/;
const FINDING = new RegExp(`^\\d+\\. \\[(${SEVERITIES.join('|')}), (${AREAS.join('|')})\\] \\S`);

/** Reads and checks the findings. Returns { problem } or { review, counts }. */
export function readReview(dir, secretValues) {
  // Read only plain files and folders, never through a link.
  if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) return { problem: 'its run folder is a link' };
  const present = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  // Problems never quote what the agent wrote: they're shown without the secret scan.
  if (present.some(name => !AGENT_FILES.includes(name))) return { problem: 'it wrote files it shouldn\'t have' };
  if (!present.includes('review.md')) return { problem: 'it didn\'t write review.md' };
  if (!fs.lstatSync(path.join(dir, 'review.md')).isFile()) return { problem: 'review.md isn\'t a plain file' };

  const review = fs.readFileSync(path.join(dir, 'review.md'), 'utf8').trim();
  if (!review || review.length > MAX_REVIEW) return { problem: `review.md is empty or over ${MAX_REVIEW} characters` };
  const lines = review.split('\n');
  const numbered = lines.filter(line => NUMBERED.test(line));
  if (numbered.length === 0 && review !== NO_FINDINGS) return { problem: `review.md has no numbered findings and isn't "${NO_FINDINGS}"` };
  const malformed = numbered.findIndex(line => !FINDING.test(line));
  if (malformed >= 0) return { problem: `finding ${malformed + 1} doesn't start with a severity and an area in brackets` };
  // Nothing but findings: it opens with one, and every other line is blank or indented under one.
  if (numbered.length > 0 && (!NUMBERED.test(lines[0]) || lines.some(line => !NUMBERED.test(line) && /^\S/.test(line)))) {
    return { problem: 'review.md holds text that is neither a finding nor indented under one' };
  }

  const secrets = findSecrets(review, secretValues);
  if (secrets.length > 0) return { problem: `its findings looked like they held ${[...new Set(secrets)].join(' and ')}, so they weren't kept` };
  const counts = Object.fromEntries(SEVERITIES.map(severity => [severity, numbered.filter(line => FINDING.exec(line)[1] === severity).length]));
  return { review, counts };
}

/**
 * Reads the reviewer's working, which shows how it got to its findings. Returns { problem } or
 * { working }. A problem never fails the review: the findings stand without it.
 */
export function readWorking(dir, secretValues) {
  const file = path.join(dir, 'working.md');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return { problem: 'it wrote none' };
  if (!stat.isFile()) return { problem: 'working.md isn\'t a plain file' };
  const working = fs.readFileSync(file, 'utf8').trim();
  if (!working || working.length > MAX_WORKING) return { problem: `working.md is empty or over ${MAX_WORKING} characters` };
  const secrets = findSecrets(working, secretValues);
  if (secrets.length > 0) return { problem: `it looked like it held ${[...new Set(secrets)].join(' and ')}` };
  return { working };
}

/** Checks the findings and keeps them. Resolves to { passed, lines }. */
export async function run({ dir, artifactDir, env }) {
  for (const name of ['PR_NUMBER', 'ISSUE_NUMBER']) {
    if (!/^\d+$/.test(env[name] ?? '')) throw new Error(`${name} must be a number, not "${env[name]}".`);
  }
  for (const name of ['HEAD_SHA', 'BASE_SHA']) {
    if (!env[name]) throw new Error(`${name} is missing, so the findings couldn't be matched to the PR.`);
  }
  const heading = `## Reviewer's findings on PR #${env.PR_NUMBER} (issue #${env.ISSUE_NUMBER}) at ${env.GITHUB_SHA}`;
  const result = env.AGENT_OUTCOME === 'success'
    ? readReview(dir, knownSecrets(env.SECRET_VALUES))
    : { problem: 'the agent run failed or reached its turn cap' };
  const summary = text => env.GITHUB_STEP_SUMMARY && fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${heading}\n\n${text}\n`);

  if (result.problem) {
    summary(withTranscriptNote(`The review didn't finish: ${result.problem}.`, env));
    return { passed: false, lines: [`::error::The review didn't finish: ${result.problem}.`] };
  }
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, 'review.md'), `${result.review}\n`);
  const notes = readWorking(dir, knownSecrets(env.SECRET_VALUES));
  if (notes.working) fs.writeFileSync(path.join(artifactDir, 'working.md'), `${notes.working}\n`);
  const record = {
    pr: Number(env.PR_NUMBER), issue: Number(env.ISSUE_NUMBER), headSha: env.HEAD_SHA, baseSha: env.BASE_SHA, mergeSha: env.GITHUB_SHA, counts: result.counts,
  };
  fs.writeFileSync(path.join(artifactDir, 'review.json'), `${JSON.stringify(record, null, 2)}\n`);
  summary(result.review);
  const total = Object.values(result.counts).reduce((sum, count) => sum + count, 0);
  const detail = SEVERITIES.map(severity => `${result.counts[severity]} ${severity}`).join(', ');
  const workingLine = notes.problem ? [`::warning::The reviewer's working wasn't kept: ${notes.problem}.`] : [];
  return { passed: true, lines: [...workingLine, total === 0 ? 'The reviewer found nothing.' : `The reviewer made ${total} finding${total === 1 ? '' : 's'}: ${detail}.`] };
}

await runIfMain(import.meta.url, env => {
  const [dir, artifactDir] = process.argv.slice(2);
  if (!dir || !artifactDir) throw new Error('Usage: review-post.mjs <run folder> <artifact folder>');
  return run({ dir, artifactDir, env });
});
