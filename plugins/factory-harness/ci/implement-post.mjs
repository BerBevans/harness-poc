// Carries out an implementer run's plan (written by implement-plan.mjs) with the implementer App's
// token: pushes the checked commit, creates or updates the PR, comments on the issue and, on an
// implement run, removes `ready`. It posts nothing the plan doesn't hold, and makes no other issue
// call: the token could edit the spec in the issue body, so a test pins the requests this script makes.
//
// The push never reads the checkout's git config, which the agent's code could have written: a
// url.<x>.insteadOf there would send the token elsewhere. It pushes from a new bare repo that borrows
// the checkout's objects, to a URL built from the Actions environment, and never force-pushes, so a
// resumed run (which merged main into the branch) must build on the branch as it is.
//
// A plan that pushes nothing turns an open ready PR into a draft on an implement run, and leaves it as
// it is on a fix run, whose Build is red anyway. A missing or malformed plan (the plan step threw)
// still gets a fixed failure comment and drafts the PR on either kind, and an implement run's `ready` is removed whatever happens (a fix run leaves the label alone), unless
// FACTORY_ISSUE or FACTORY_RUN_KIND is bad: then it fails before touching anything.
//
// Usage: node implement-post.mjs <plan file>
// Every comment it posts ends with a run marker (lib/run-marker.mjs) saying the run's kind, outcome and
// pushed commit, for the fix loop's trigger to read.
//
// Environment: FACTORY_REPO (absolute), FACTORY_ISSUE, FACTORY_RUN_KIND (implement or fix, required:
// a default could let a fix run pass for an implementer run and slip past the fix loop's cap),
// PLAN_OUTCOME (the plan step's outcome), GITHUB_API_URL, GITHUB_GRAPHQL_URL,
// GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (the implementer App's: contents, pull requests
// and issues write).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMMIT_SHA, plumbingEnvironment } from './dotnet.mjs';
import { OUTCOMES, failureComment } from './implement-plan.mjs';
import { getJson, runIfMain } from './lib/pull-request.mjs';
import { RUN_KINDS, withMarker } from './lib/run-marker.mjs';
import { GIT_SETTINGS } from './run-agent.mjs';

export const READY_LABEL = 'ready';
const PLAN_KEYS = ['comment', 'head', 'issue', 'outcome', 'pr', 'push'];
const MAX_COMMENT = 5000;

export const POSTING_FAILED =
  'The implementer\'s run was checked, but pushing its branch or updating the PR failed, so its comment wasn\'t posted. ' +
  'Check the workflow run, then re-apply `ready` to run it again.';

export const branchName = issue => `factory/issue-${issue}`;

export const fixedPrBody = issue =>
  `The implementer's run for #${issue} didn't finish, so this draft holds its work so far. See the issue's comments.`;

const sameKeys = (object, keys) =>
  object !== null && typeof object === 'object' && !Array.isArray(object) &&
  JSON.stringify(Object.keys(object).sort()) === JSON.stringify(keys);

/** Reads the plan and checks its shape exactly, so nothing the plan step didn't decide gets posted. */
export function readPlan(planFile, issue) {
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const valid = sameKeys(plan, PLAN_KEYS) &&
    plan.issue === issue &&
    typeof plan.push === 'boolean' &&
    (plan.push ? COMMIT_SHA.test(plan.head ?? '') : plan.head === null || COMMIT_SHA.test(plan.head ?? '')) &&
    (plan.pr === null || (plan.push && sameKeys(plan.pr, ['body', 'draft']) && typeof plan.pr.draft === 'boolean' &&
      (plan.pr.body === null || (typeof plan.pr.body === 'string' && plan.pr.body.length > 0)))) &&
    typeof plan.comment === 'string' && plan.comment.length > 0 && plan.comment.length <= MAX_COMMENT &&
    (plan.outcome === null || OUTCOMES.includes(plan.outcome));
  if (!valid) throw new Error('The plan isn\'t in the shape implement-plan.mjs writes.');
  return plan;
}

/**
 * Pushes `head` to the branch from a new bare repo whose objects/info/alternates points at the
 * checkout's objects, so no config, hook or remote of the checkout is read. No hook runs: the new repo
 * has none, and core.hooksPath=/dev/null comes through the environment, which beats any repo config.
 * The token goes in an HTTP header through the environment, never on the command line.
 */
export function pushBranch({ repo, head, branch, url, token, run = spawnSync }) {
  // The temp repo borrows the objects but not the shallow list, so a shallow checkout may fail to push.
  if (fs.existsSync(path.join(repo, '.git', 'shallow'))) throw new Error('The checkout is shallow, so its branch can\'t be pushed reliably; check out with fetch-depth: 0.');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-push-'));
  try {
    const settings = [
      ...GIT_SETTINGS, ['core.hooksPath', '/dev/null'], ['core.commitGraph', 'false'], ['push.recurseSubmodules', 'no'],
      ['http.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`],
    ];
    const env = {
      ...plumbingEnvironment(), GIT_DIR: temp, GIT_TERMINAL_PROMPT: '0', GIT_GRAFT_FILE: '/dev/null/no-grafts',
      GIT_CONFIG_COUNT: String(settings.length),
      ...Object.fromEntries(settings.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
    };
    const git = args => {
      const result = run('git', args, { encoding: 'utf8', env, cwd: temp });
      // stderr can't hold the token: it travels in a header, and no trace setting is passed.
      if (result.status !== 0 || result.error) {
        throw new Error(`git ${args[0]} failed (exit code ${result.status}): ${(result.stderr ?? '').trim().slice(0, 500) || result.error?.message}`);
      }
    };
    git(['init', '--quiet', '--bare']);
    fs.writeFileSync(path.join(temp, 'objects', 'info', 'alternates'), `${path.join(repo, '.git', 'objects')}\n`);
    git(['push', '--quiet', url, `${head}:refs/heads/${branch}`]);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** The GitHub calls, each checked: a 403 most likely means the App lacks a permission. */
export function githubClient({ apiUrl, graphqlUrl, repository, token, fetchImpl = fetch }) {
  const send = async (method, url, body, allowed = []) => {
    const response = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok && !allowed.includes(response.status)) {
      const hint = response.status === 403 ? ' Check the implementer App has the permission and the installation accepted it.' : '';
      throw new Error(`GitHub API returned ${response.status} for ${method} ${url}.${hint}`);
    }
    return response.ok ? response.json() : null;
  };
  const repoUrl = `${apiUrl}/repos/${repository}`;
  return {
    repo: () => getJson(repoUrl, token, fetchImpl),
    issue: issue => getJson(`${repoUrl}/issues/${issue}`, token, fetchImpl),
    openPulls: branch => getJson(`${repoUrl}/pulls?state=open&head=${encodeURIComponent(`${repository.split('/')[0]}:${branch}`)}`, token, fetchImpl),
    createPull: body => send('POST', `${repoUrl}/pulls`, body),
    updatePull: (number, body) => send('PATCH', `${repoUrl}/pulls/${number}`, body),
    setDraft: (nodeId, draft) => send('POST', graphqlUrl, {
      query: `mutation($id: ID!) { ${draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview'}(input: { pullRequestId: $id }) { clientMutationId } }`,
      variables: { id: nodeId },
    }).then(result => { if (result?.errors) throw new Error(`GitHub GraphQL returned errors setting the PR's draft state.`); }),
    comment: (issue, body) => send('POST', `${repoUrl}/issues/${issue}/comments`, { body }),
    // A label already gone is fine: a rerun mustn't fail on it.
    removeReady: issue => send('DELETE', `${repoUrl}/issues/${issue}/labels/${READY_LABEL}`, undefined, [404]),
  };
}

/** Creates the PR, or updates the open one: the description when the plan has one, and its draft state. */
export async function upsertPull(client, { issue, branch, pr }) {
  const [existing] = await client.openPulls(branch);
  if (!existing) {
    const [{ default_branch: base }, { title }] = await Promise.all([client.repo(), client.issue(issue)]);
    const created = await client.createPull({ title, head: branch, base, body: pr.body ?? fixedPrBody(issue), draft: pr.draft });
    return `Opened PR #${created.number}${pr.draft ? ' as a draft' : ''}.`;
  }
  if (pr.body !== null) await client.updatePull(existing.number, { body: pr.body });
  // The PR's state follows the latest run both ways, so a draft says the work isn't ready.
  if (existing.draft !== pr.draft) await client.setDraft(existing.node_id, pr.draft);
  return `Updated PR #${existing.number}${existing.draft !== pr.draft ? `, now ${pr.draft ? 'a draft' : 'ready for review'}` : ''}.`;
}

/** Turns the open PR, if any and ready, into a draft: a run that pushed nothing still says the work isn't ready. */
export async function draftOpenPull(client, branch) {
  const [existing] = await client.openPulls(branch);
  if (!existing || existing.draft) return null;
  await client.setDraft(existing.node_id, true);
  return `PR #${existing.number} is now a draft.`;
}

async function post({ planFile, env, client, issue, push, kind }) {
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be the absolute path of the checkout.');
  const branch = branchName(issue);
  let plan;
  try {
    // Only a plan the plan step wrote in this run counts: if it threw, a file at the path isn't its.
    if (env.PLAN_OUTCOME !== 'success') throw new Error('The plan step didn\'t succeed.');
    plan = readPlan(planFile, issue);
  } catch {
    await client.comment(issue, withMarker(failureComment('the step that checks its work failed, so there was nothing safe to post', false, env), { kind, outcome: null, head: null }));
    const drafted = await draftOpenPull(client, branch);
    return { passed: false, lines: ['::error::No valid plan, so only a failure comment was posted.', ...(drafted ? [drafted] : [])] };
  }
  const lines = [];
  try {
    if (plan.push) {
      push({ repo: env.FACTORY_REPO, head: plan.head, branch, url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}.git`, token: env.GITHUB_TOKEN });
      lines.push(`Pushed ${plan.head} to ${branch}.`);
    }
    // A fix run that pushed nothing leaves the PR as the implementer's run left it: its Build is red anyway.
    const updated = plan.pr ? await upsertPull(client, { issue, branch, pr: plan.pr }) : kind === 'implement' ? await draftOpenPull(client, branch) : null;
    if (updated) lines.push(updated);
  } catch (error) {
    await client.comment(issue, withMarker(POSTING_FAILED, { kind, outcome: null, head: null }));
    throw error;
  }
  await client.comment(issue, withMarker(plan.comment, { kind, outcome: plan.outcome, head: plan.push ? plan.head : null }));
  lines.push('Commented on the issue.');
  return { passed: plan.outcome !== null, lines };
}

/** Carries out the plan, then removes `ready` whatever happened. Resolves to { passed, lines }. */
export async function run({ planFile, env, fetchImpl = fetch, push = pushBranch }) {
  if (!/^\d+$/.test(env.FACTORY_ISSUE ?? '')) throw new Error(`FACTORY_ISSUE must be an issue number, not "${env.FACTORY_ISSUE}".`);
  const issue = Number(env.FACTORY_ISSUE);
  const kind = env.FACTORY_RUN_KIND;
  if (!RUN_KINDS.includes(kind)) throw new Error(`FACTORY_RUN_KIND must be one of ${RUN_KINDS.join(', ')}, not "${kind}".`);
  const client = githubClient({
    apiUrl: env.GITHUB_API_URL, graphqlUrl: env.GITHUB_GRAPHQL_URL, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl,
  });
  let result;
  let failure;
  try {
    result = await post({ planFile, env, client, issue, push, kind });
  } catch (error) {
    failure = error;
  }
  // A fix run never had a `ready` of its own: its recheck saw none. One there now is the owner's, applied
  // while the fix ran, and removing it would stop the run it queued.
  try {
    if (kind === 'implement') await client.removeReady(issue);
  } catch (error) {
    // Keep the first error: it says what went wrong with the run.
    if (!failure) throw error;
    failure = new Error(`${failure.message} Removing the ${READY_LABEL} label failed too: ${error.message}`);
  }
  if (failure) throw failure;
  return result;
}

await runIfMain(import.meta.url, env => {
  const [planFile] = process.argv.slice(2);
  if (!planFile) throw new Error('Usage: implement-post.mjs <plan file>');
  return run({ planFile, env });
});
