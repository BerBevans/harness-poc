// Scores a mutation check whose core projects were mutated in separate jobs (run-mutation.mjs with
// MUTATE_PROJECT set). The projects are scored together, as when one job mutates them all.
//
// Each job says which projects the PR's changes chose. This fails unless every job succeeded, they
// all chose the same projects and each chosen project left a report, so a project missing from the
// workflow's list can't go unmutated unnoticed.
//
// Usage, on pull_request: node score-mutation.mjs <folder holding the jobs' results>

import fs from 'node:fs';
import path from 'node:path';
import { OVERRIDE_LABEL, evaluate, tally } from './mutation.mjs';
import { applyOverride } from './lib/override-label.mjs';
import { parseUserIds, runIfMain } from './lib/pull-request.mjs';

const CHOICE_FILE = 'chosen.json';
const REPORT_FILE = 'report.json';

/** Leaves one project's result in `folder`. `report` is null when the PR's changes don't choose the project. */
export function writeProjectResult(folder, { project, chosen, report }) {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, CHOICE_FILE), JSON.stringify({ project, chosen }));
  if (report) fs.writeFileSync(path.join(folder, REPORT_FILE), JSON.stringify(report));
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * Reads every project's result from the folders directly under `root`, or from `root` itself, where
 * a download that matched only one artifact may leave it.
 */
export function readProjectResults(root) {
  const names = fs.existsSync(root) ? fs.readdirSync(root) : [];
  const folders = names.includes(CHOICE_FILE) ? [root] : names.map(name => path.join(root, name));
  return folders.sort().map(folder => {
    const report = path.join(folder, REPORT_FILE);
    return { ...readJson(path.join(folder, CHOICE_FILE)), report: fs.existsSync(report) ? readJson(report) : null };
  });
}

/** Scores the projects' results. Returns { result, overridable }. Throws if any of them is missing or they disagree. */
export function scoreProjects(results, repoRoot) {
  if (results.length === 0) throw new Error('No project left a mutation result.');
  const [{ chosen }] = results;
  if (results.some(result => JSON.stringify(result.chosen) !== JSON.stringify(chosen))) {
    throw new Error('The jobs chose different projects to mutate, so the PR changed while they ran. Re-run all of them.');
  }
  const missing = chosen.filter(name => results.filter(result => result.project === name && result.report).length !== 1);
  if (missing.length > 0) {
    throw new Error(`This PR's changes call for mutating ${missing.join(', ')}, which needs exactly one report each. ` +
      "The Build workflow's list of projects to mutate must name them. Only the owner can change it, so an agent should stop here and say so.");
  }
  if (chosen.length === 0) {
    return { result: { passed: true, lines: ['This PR changes no core code or unit tests, so there is nothing to mutate.'] }, overridable: false };
  }
  return { result: evaluate(tally(results.filter(({ project }) => chosen.includes(project)).map(({ report }) => report), repoRoot)), overridable: true };
}

await runIfMain(import.meta.url, async env => {
  const [root] = process.argv.slice(2);
  if (!root) throw new Error("Usage: score-mutation.mjs <folder holding the jobs' results>");
  if (env.GITHUB_EVENT_NAME !== 'pull_request') throw new Error(`Mutation scoring must run on pull_request, not ${env.GITHUB_EVENT_NAME}.`);
  // A result left by an earlier attempt could otherwise stand in for a job that failed this time.
  if (env.JOBS_RESULT !== 'success') throw new Error(`The jobs that mutate the projects ended "${env.JOBS_RESULT}", not "success", so there is no score. Their logs say why.`);
  const allowedUserIds = parseUserIds(env.OVERRIDE_USER_IDS, 'OVERRIDE_USER_IDS');
  const { result, overridable } = scoreProjects(readProjectResults(root), env.GITHUB_WORKSPACE);
  if (result.passed || !overridable) return result;
  const pr = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request;
  const api = { apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, number: pr.number, token: env.GITHUB_TOKEN };
  return applyOverride(result, { label: OVERRIDE_LABEL, allowedUserIds, api, head: pr.head, authorId: pr.user?.id });
});
