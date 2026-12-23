// What every CI check on a pull request shares: reading the PR from the Actions event,
// deciding who is exempt, listing the changed files from the API, and reporting.
//
// Checks run on pull_request_target, which uses the workflow from the target branch, so a PR
// can't edit a check out of its own run. That event runs with the repo's token, so checks never
// check out or run the PR's code: they read what they need from the API.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Dependabot bumps action and package versions. New packages are caught by the package check.
export const DEPENDABOT_USER_ID = 49699333;

const PAGE_SIZE = 100;
// The pull request files API returns at most 3,000 files.
const MAX_PAGES = 30;

/** Parses a comma- or space-separated list of numeric GitHub user IDs. */
export function parseUserIds(text, name = 'EXEMPT_USER_IDS') {
  const parts = String(text ?? '').split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) throw new Error(`${name} is empty. Name at least the repo owner.`);
  const bad = parts.find(part => !/^\d+$/.test(part));
  if (bad) throw new Error(`${name} must hold numeric user IDs, not logins: "${bad}".`);
  return parts.map(Number);
}

export function isExempt(author, exemptUserIds) {
  return exemptUserIds.includes(author.id) || (author.type === 'Bot' && author.id === DEPENDABOT_USER_ID);
}

export const exemptResult = (author, checkName) =>
  ({ passed: true, lines: [`${author.login} is exempt from the ${checkName}.`] });

/** A failing result when the API listed fewer files than the PR changed, otherwise null. */
export function incompleteListing(files, changedFileCount) {
  if (files.length === changedFileCount) return null;
  return {
    passed: false,
    lines: [`Listed ${files.length} of the ${changedFileCount} changed files, so the PR can't be checked. ` +
      'Split it into smaller PRs.'],
  };
}

// GitHub sometimes answers a 5xx or 429 that a retry gets past (a 503 failed a product Build
// on 2026-12-10). Only reads retry: a write that errored may still have landed.
export const RETRY_DELAYS_MS = [2000, 5000, 10000];
const isTransient = status => status === 429 || status >= 500;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Reads JSON from the GitHub API. Retries a 5xx, a 429 or a network failure after each of `delays`,
 * then throws. Throws at once on any other error status.
 */
export async function getJson(url, token, fetchImpl = fetch, { delays = RETRY_DELAYS_MS, sleep = wait } = {}) {
  for (let attempt = 0; ; attempt++) {
    const retriesLeft = attempt < delays.length;
    let response;
    try {
      response = await fetchImpl(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      });
    } catch (error) {
      // fetch reports a network failure as a TypeError; anything else is a bug, not worth a retry.
      if (!(error instanceof TypeError) || !retriesLeft) throw error;
      await sleep(delays[attempt]);
      continue;
    }
    if (response.ok) return response.json();
    if (!isTransient(response.status) || !retriesLeft) {
      const tries = attempt === 0 ? '' : ` (tried ${attempt + 1} times)`;
      throw new Error(`GitHub API returned ${response.status} for ${url}${tries}.`);
    }
    await sleep(delays[attempt]);
  }
}

export async function fetchChangedFiles({ apiUrl, repository, number, token, fetchImpl = fetch }) {
  const files = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = `${apiUrl}/repos/${repository}/pulls/${number}/files?per_page=${PAGE_SIZE}&page=${page}`;
    const batch = await getJson(url, token, fetchImpl);
    files.push(...batch);
    if (batch.length < PAGE_SIZE) break;
  }
  return files;
}

/**
 * Reads the PR and its changed files from the Actions environment, then hands them to `evaluate`.
 * Throws if the check can't decide.
 */
export async function runOnPullRequest({
  checkName, evaluate, env, readEvent = path => JSON.parse(readFileSync(path, 'utf8')), fetchImpl,
}) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request_target') {
    throw new Error(`The ${checkName} must run on pull_request_target, not ${env.GITHUB_EVENT_NAME}. ` +
      'On pull_request, a PR could change the workflow that runs the check.');
  }
  const exemptUserIds = parseUserIds(env.EXEMPT_USER_IDS);
  const event = readEvent(env.GITHUB_EVENT_PATH);
  const pr = event.pull_request;
  const files = await fetchChangedFiles({
    apiUrl: env.GITHUB_API_URL,
    repository: env.GITHUB_REPOSITORY,
    number: pr.number,
    token: env.GITHUB_TOKEN,
    fetchImpl,
  });
  return evaluate({
    author: checkedAuthor(pr.user, event.sender, exemptUserIds),
    number: pr.number, head: pr.head, base: pr.base, files, changedFileCount: pr.changed_files, exemptUserIds, action: event.action,
  });
}

/**
 * Whose exemption counts: the PR's opener, unless someone who isn't exempt sent this event (pushed
 * to the branch, say). Then the check holds them to the rules, so pushing to the owner's or
 * Dependabot's PR doesn't skip it. A missing sender counts as not exempt.
 */
export function checkedAuthor(opener, sender, exemptUserIds) {
  if (!isExempt(opener, exemptUserIds) || (sender && isExempt(sender, exemptUserIds))) return opener;
  return sender ?? { login: 'an unknown sender', id: null, type: 'User' };
}

/**
 * Formats a GitHub Actions error annotation, so it shows against the file (and line) in the PR, or
 * against the run when path is null. A line break of any kind in the message is escaped, so the
 * message can't start a workflow command of its own.
 */
export function annotation(path, message, line) {
  const escapeData = text => String(text).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const escapeProperty = text => escapeData(text).replace(/:/g, '%3A').replace(/,/g, '%2C');
  if (path === null) return `::error::${escapeData(message)}`;
  const location = line === undefined ? '' : `,line=${line}`;
  return `::error file=${escapeProperty(path)}${location}::${escapeData(message)}`;
}

/** Runs `check` when `moduleUrl` is the script node was started with. Fails closed on any error. */
export async function runIfMain(moduleUrl, check) {
  if (!process.argv[1] || moduleUrl !== pathToFileURL(process.argv[1]).href) return;
  try {
    const result = await check(process.env);
    for (const line of result.lines) console.log(line);
    process.exitCode = result.passed ? 0 : 1;
  } catch (error) {
    // A check that can't decide must not pass.
    console.log(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
