// Replays the reviewer on factory PRs it has already reviewed, so a prompt or model change can be
// compared with the scored findings without spending a new feature on it.
//
// Usage: node replay.mjs matrix                 writes the jobs to run, from CASES, REPEATS and PROMPTS
//        node replay.mjs input <case>           run in the checked-out merge commit, writes the input
//        node replay.mjs record <file>          writes what gave the findings, from CASE, ATTEMPT, PROMPT, MODEL
//                                               and GITHUB_SHA
// Environment: GITHUB_OUTPUT; for input also GITHUB_GRAPHQL_URL, GITHUB_TOKEN and PRODUCT_REPOSITORY.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { buildInput, refuseLinks } from '../../plugins/factory-harness/ci/review-input.mjs';
import { runIfMain } from '../../plugins/factory-harness/ci/lib/pull-request.mjs';
import { specFromBody } from '../../plugins/factory-harness/ci/lib/spec-body.mjs';

export const CASES = JSON.parse(fs.readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const INPUT_FILE = '.factory/run/input.md';
const MAX_REPEATS = 5;
const PROMPTS = new URL('../../plugins/factory-harness/prompts/', import.meta.url);

/** The matrix: every chosen case, `repeats` times with each prompt, since two reviews of one diff can differ. */
export function matrix({ names, repeats, prompts = 'reviewer', cases = CASES }) {
  const count = Number(repeats);
  if (!Number.isInteger(count) || count < 1 || count > MAX_REPEATS) throw new Error(`Repeats must be 1 to ${MAX_REPEATS}.`);
  const wanted = names.split(/[\s,]+/).filter(Boolean);
  if (wanted.length === 0) throw new Error('Name at least one case, or all.');
  const chosen = wanted.includes('all') ? cases : [...new Set(wanted)].map(name => findCase(name, cases));
  const roles = [...new Set(prompts.split(/[\s,]+/).filter(Boolean))];
  if (roles.length === 0) throw new Error('Name at least one prompt.');
  for (const role of roles) {
    if (!/^reviewer(-[a-z]+)?$/.test(role) || !fs.existsSync(new URL(`${role}.md`, PROMPTS))) throw new Error(`There's no reviewer prompt called "${role}".`);
  }
  return chosen.flatMap(({ name, mergeSha }) => roles.flatMap(prompt =>
    Array.from({ length: count }, (_, i) => ({ name, mergeSha, prompt, attempt: i + 1 }))));
}

export function findCase(name, cases = CASES) {
  const found = cases.find(candidate => candidate.name === name);
  if (!found) throw new Error(`There's no case called "${name}". The cases are ${cases.map(c => c.name).join(', ')}.`);
  return found;
}

/** The spec as the reviewer saw it: the newest edit of the issue's body made by then. */
export function specAt(edits, reviewedAt) {
  const limit = Date.parse(reviewedAt);
  const [latest] = edits
    .filter(edit => Date.parse(edit.editedAt) <= limit)
    .sort((a, b) => Date.parse(b.editedAt) - Date.parse(a.editedAt));
  const spec = specFromBody(latest?.diff);
  if (!spec) throw new Error(`The issue had no spec at ${reviewedAt}.`);
  return spec;
}

const QUERY = `query($owner: String!, $name: String!, $issue: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $issue) {
    title userContentEdits(first: 100) { pageInfo { hasNextPage } nodes { editedAt diff } } } } }`;

export async function readIssue({ issue, env, fetchImpl = fetch }) {
  const [owner, name] = env.PRODUCT_REPOSITORY.split('/');
  const response = await fetchImpl(env.GITHUB_GRAPHQL_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: QUERY, variables: { owner, name, issue } }),
  });
  if (!response.ok) throw new Error(`GitHub's GraphQL API returned ${response.status}.`);
  const { data, errors } = await response.json();
  const found = data?.repository?.issue;
  if (errors?.length || !found?.userContentEdits) throw new Error(`Couldn't read the edits of issue #${issue}.`);
  if (found.userContentEdits.pageInfo.hasNextPage) throw new Error(`Issue #${issue} has more edits than one page.`);
  return { title: found.title, edits: found.userContentEdits.nodes };
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

/** Writes the reviewer's input for a case. Returns the values the later steps need. */
export async function writeInput({ name, env, fetchImpl, revParse = rev => git('rev-parse', rev), cases = CASES }) {
  const replayed = findCase(name, cases);
  if (revParse('HEAD') !== replayed.mergeSha || revParse('HEAD^2') !== replayed.headSha) {
    throw new Error(`The checkout isn't ${name}'s merge commit.`);
  }
  const { title, edits } = await readIssue({ issue: replayed.issue, env, fetchImpl });
  const spec = specAt(edits, replayed.reviewedAt);
  refuseLinks(INPUT_FILE);
  fs.rmSync(path.dirname(INPUT_FILE), { recursive: true, force: true });
  fs.mkdirSync(path.dirname(INPUT_FILE), { recursive: true });
  fs.writeFileSync(INPUT_FILE, buildInput({ issue: { number: replayed.issue, title }, pr: replayed.pr, spec }));
  return { pr: replayed.pr, issue: replayed.issue, 'head-sha': replayed.headSha, 'base-sha': revParse('HEAD^1') };
}

/** What gave a replay's findings, so two runs' artifacts can be told apart. */
export function replayRecord(env) {
  const record = { case: env.CASE, attempt: Number(env.ATTEMPT), prompt: env.PROMPT, model: env.MODEL, harnessSha: env.GITHUB_SHA };
  const missing = Object.keys(record).find(key => !record[key]);
  if (missing) throw new Error(`The replay's ${missing} is missing.`);
  return record;
}

await runIfMain(import.meta.url, async env => {
  const [command, name] = process.argv.slice(2);
  if (command === 'record' && name) {
    fs.writeFileSync(name, `${JSON.stringify(replayRecord(env), null, 2)}\n`);
    return { passed: true, lines: [] };
  }
  let outputs;
  if (command === 'matrix') outputs = { include: JSON.stringify(matrix({ names: env.CASES ?? '', repeats: env.REPEATS, prompts: env.PROMPTS })) };
  else if (command === 'input' && name) outputs = await writeInput({ name, env });
  else throw new Error('Usage: replay.mjs matrix | input <case> | record <file>');
  const text = Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join('');
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, text);
  return { passed: true, lines: [text.trim()] };
});
