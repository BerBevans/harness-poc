// What the scripts that write to the private holdout repo share: its API, and reading the public spec.
// Their environment: GITHUB_API_URL, GITHUB_REPOSITORY (the holdout repo), GITHUB_REPOSITORY_OWNER,
// GITHUB_TOKEN and, for readSpec, PRODUCT_REPOSITORY (public, owner/name) and OWNER_USER_IDS.

import { getJson, parseUserIds } from './pull-request.mjs';
import { specFromBody } from './spec-body.mjs';

export const BASE = 'main';

/** The holdout repo's API. getOrNull gives null for a 404. */
export function holdoutRepo({ env, fetchImpl }) {
  const base = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`;
  const get = async resource => getJson(`${base}/${resource}`, env.GITHUB_TOKEN, fetchImpl);
  const getOrNull = async resource => {
    try {
      return await get(resource);
    } catch (error) {
      if (error.message.startsWith('GitHub API returned 404 ')) return null;
      throw error;
    }
  };
  const send = async (method, resource, body) => {
    const response = await fetchImpl(`${base}/${resource}`, {
      method,
      headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`GitHub API returned ${response.status} for ${method} ${resource}.`);
    return response.status === 204 ? null : response.json();
  };
  const openPr = async branch => (await get(`pulls?state=open&base=${BASE}&head=${env.GITHUB_REPOSITORY_OWNER}:${branch}`))[0];
  /** Starts a branch with no open PR from main. One of that name is left over from a closed PR. */
  const startBranch = async branch => {
    const { object: { sha } } = await get(`git/ref/heads/${BASE}`);
    if (await getOrNull(`git/ref/heads/${branch}`)) await send('PATCH', `git/refs/heads/${branch}`, { sha, force: true });
    else await send('POST', 'git/refs', { ref: `refs/heads/${branch}`, sha });
  };
  /** Opens a PR from the branch and asks the owner to review it, so they're told. Resolves to its number. */
  const openNewPr = async ({ title, branch, body }) => {
    const { number } = await send('POST', 'pulls', { title, head: branch, base: BASE, body });
    await send('POST', `pulls/${number}/requested_reviewers`, { reviewers: [env.GITHUB_REPOSITORY_OWNER] });
    return number;
  };
  return { get, getOrNull, send, openPr, startBranch, openNewPr };
}

export function issueNumber(text) {
  if (!/^[1-9]\d*$/.test(text ?? '')) throw new Error(`ISSUE_NUMBER must be an issue number, not "${text}".`);
  return Number(text);
}

/** The product issue's title and public spec. Throws unless the owner opened it and it has a spec. */
export async function readSpec({ env, issue, fetchImpl }) {
  const ownerUserIds = parseUserIds(env.OWNER_USER_IDS, 'OWNER_USER_IDS');
  if (!/^[\w.-]+\/[\w.-]+$/.test(env.PRODUCT_REPOSITORY ?? '')) throw new Error('PRODUCT_REPOSITORY must be owner/name.');
  const product = await getJson(`${env.GITHUB_API_URL}/repos/${env.PRODUCT_REPOSITORY}/issues/${issue}`, env.GITHUB_TOKEN, fetchImpl);
  if (product.pull_request) throw new Error(`#${issue} is a pull request, not an issue.`);
  if (!ownerUserIds.includes(product.user?.id)) throw new Error(`#${issue} wasn't opened by the owner, so someone else can edit its body.`);
  const spec = specFromBody(product.body);
  if (!spec) throw new Error(`#${issue} has no spec from the spec agent.`);
  return { title: product.title, spec };
}
