import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POSTING_FAILED, fixedPrBody, pushBranch, readPlan, run } from '../implement-post.mjs';
import { readRunMarker } from '../lib/run-marker.mjs';
import { stoppedPlan } from '../branch-prep.mjs';

const SHA = 'a'.repeat(40);
const API = 'https://api.example.test';
const REPO = `${API}/repos/owner/product`;
const PULLS = `${REPO}/pulls?state=open&head=owner%3Afactory%2Fissue-35`;

const tempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const planFile = (t, plan) => {
  const file = path.join(tempDir(t, 'implement-post-'), 'plan.json');
  if (plan !== undefined) fs.writeFileSync(file, typeof plan === 'string' ? plan : JSON.stringify(plan));
  return file;
};

const plan = overrides => ({
  issue: 35, head: SHA, push: true, pr: { draft: false, body: '## Summary\n\nAdds lists.' }, comment: 'done: lists added.', outcome: 'done', ...overrides,
});

/** A fake GitHub that records each request as "METHOD url" and answers from `answers`. */
function fakeGitHub({ openPulls = [], status = {} } = {}) {
  const requests = [];
  const bodies = [];
  const fetchImpl = async (url, { method = 'GET', body } = {}) => {
    const key = `${method} ${url}`;
    requests.push(key);
    bodies.push(body === undefined ? undefined : JSON.parse(body));
    const json = {
      [`GET ${PULLS}`]: openPulls,
      [`GET ${REPO}`]: { default_branch: 'main' },
      [`GET ${REPO}/issues/35`]: { title: 'Task lists' },
      [`POST ${REPO}/pulls`]: { number: 90 },
    }[key] ?? {};
    const code = status[key] ?? 200;
    return { ok: code < 300, status: code, json: async () => json };
  };
  return { requests, bodies, fetchImpl };
}

const env = {
  FACTORY_ISSUE: '35', FACTORY_REPO: '/work/product', GITHUB_API_URL: API, GITHUB_GRAPHQL_URL: `${API}/graphql`,
  GITHUB_SERVER_URL: 'https://github.example.test', GITHUB_REPOSITORY: 'owner/product', GITHUB_TOKEN: 'app-token',
  PLAN_OUTCOME: 'success', FACTORY_RUN_KIND: 'implement',
};

const posting = async (t, thePlan, github, push = () => {}, envOverrides = {}) =>
  run({ planFile: planFile(t, thePlan), env: { ...env, ...envOverrides }, fetchImpl: github.fetchImpl, push });

test('a done run with no PR yet pushes, opens a ready PR titled as the issue, comments and removes ready', async t => {
  const github = fakeGitHub();
  const pushes = [];
  const result = await posting(t, plan(), github, options => pushes.push(options));
  assert.deepEqual(pushes.map(({ head, branch, url, token }) => [head, branch, url, token]),
    [[SHA, 'factory/issue-35', 'https://github.example.test/owner/product.git', 'app-token']]);
  assert.deepEqual(github.requests, [
    `GET ${PULLS}`, `GET ${REPO}`, `GET ${REPO}/issues/35`, `POST ${REPO}/pulls`,
    `POST ${REPO}/issues/35/comments`, `DELETE ${REPO}/issues/35/labels/ready`,
  ]);
  assert.deepEqual(github.bodies[3], { title: 'Task lists', head: 'factory/issue-35', base: 'main', body: '## Summary\n\nAdds lists.', draft: false });
  assert.deepEqual(github.bodies[4], { body: `done: lists added.\n\n<!-- factory-run kind=implement outcome=done head=${SHA} -->` });
  assert.equal(result.passed, true);
});

test('a later done run replaces the description and marks the earlier draft ready', async t => {
  const github = fakeGitHub({ openPulls: [{ number: 90, draft: true, node_id: 'PR_90' }] });
  await posting(t, plan(), github);
  assert.deepEqual(github.requests, [
    `GET ${PULLS}`, `PATCH ${REPO}/pulls/90`, `POST ${API}/graphql`, `POST ${REPO}/issues/35/comments`, `DELETE ${REPO}/issues/35/labels/ready`,
  ]);
  assert.match(github.bodies[2].query, /markPullRequestReadyForReview/);
  assert.deepEqual(github.bodies[2].variables, { id: 'PR_90' });
});

test('a failed run turns a ready PR back into a draft and keeps its description', async t => {
  const github = fakeGitHub({ openPulls: [{ number: 90, draft: false, node_id: 'PR_90' }] });
  const result = await posting(t, plan({ pr: { draft: true, body: null }, comment: 'The run didn\'t finish.', outcome: null }), github);
  assert.deepEqual(github.requests, [
    `GET ${PULLS}`, `POST ${API}/graphql`, `POST ${REPO}/issues/35/comments`, `DELETE ${REPO}/issues/35/labels/ready`,
  ]);
  assert.match(github.bodies[1].query, /convertPullRequestToDraft/);
  assert.equal(result.passed, false);
});

test('a failed run opening its first PR uses the fixed description', async t => {
  const github = fakeGitHub();
  await posting(t, plan({ pr: { draft: true, body: null }, outcome: null }), github);
  assert.deepEqual(github.requests, [
    `GET ${PULLS}`, `GET ${REPO}`, `GET ${REPO}/issues/35`, `POST ${REPO}/pulls`, `POST ${REPO}/issues/35/comments`, `DELETE ${REPO}/issues/35/labels/ready`,
  ]);
  assert.equal(github.bodies[3].body, fixedPrBody(35));
  assert.equal(github.bodies[3].draft, true);
});

test('a plan with nothing to push only comments, and an already removed label is fine', async t => {
  const github = fakeGitHub({ status: { [`DELETE ${REPO}/issues/35/labels/ready`]: 404 } });
  let pushed = false;
  await posting(t, plan({ push: false, head: null, pr: null, comment: 'Nothing was pushed.', outcome: null }), github, () => { pushed = true; });
  assert.equal(pushed, false);
  assert.deepEqual(github.requests, [`GET ${PULLS}`, `POST ${REPO}/issues/35/comments`, `DELETE ${REPO}/issues/35/labels/ready`]);
});

test('a run that pushes nothing, or has no plan, turns a ready PR back into a draft', async t => {
  const cases = [
    [plan({ push: false, head: null, pr: null, outcome: null }), {}, [`GET ${PULLS}`, `POST ${API}/graphql`, `POST ${REPO}/issues/35/comments`]],
    [plan(), { PLAN_OUTCOME: 'failure' }, [`POST ${REPO}/issues/35/comments`, `GET ${PULLS}`, `POST ${API}/graphql`]],
  ];
  for (const [thePlan, extra, expected] of cases) {
    const github = fakeGitHub({ openPulls: [{ number: 90, draft: false, node_id: 'PR_90' }] });
    await posting(t, thePlan, github, () => assert.fail('must not push'), extra);
    assert.deepEqual(github.requests, [...expected, `DELETE ${REPO}/issues/35/labels/ready`]);
    assert.match(github.bodies[github.requests.indexOf(`POST ${API}/graphql`)].query, /convertPullRequestToDraft/);
  }
});

test('a fix run that pushes nothing fails and comments, but leaves the PR as the implementer left it', async t => {
  const github = fakeGitHub({ openPulls: [{ number: 90, draft: false, node_id: 'PR_90' }] });
  const result = await posting(t, plan({ push: false, head: null, pr: null, comment: 'Nothing changed.', outcome: null }), github, () => assert.fail('must not push'), { FACTORY_RUN_KIND: 'fix' });
  assert.equal(result.passed, false);
  assert.deepEqual(github.requests, [`POST ${REPO}/issues/35/comments`]);
  assert.deepEqual(readRunMarker(github.bodies[0].body), { kind: 'fix', outcome: 'failed', head: null });
});

test('a missing or malformed plan, or one the plan step didn\'t finish, posts only a fixed failure comment', async t => {
  const cases = [[undefined], ['not json'], [JSON.stringify({ ...plan(), extra: 'x' })], [plan(), { PLAN_OUTCOME: 'failure' }]];
  for (const [bad, extra] of cases) {
    const github = fakeGitHub();
    const result = await posting(t, bad, github, () => assert.fail('must not push'), extra);
    assert.deepEqual(github.requests, [`POST ${REPO}/issues/35/comments`, `GET ${PULLS}`, `DELETE ${REPO}/issues/35/labels/ready`]);
    assert.match(github.bodies[0].body, /the step that checks its work failed.*Nothing was pushed/);
    assert.equal(result.passed, false);
  }
  const github = fakeGitHub();
  await posting(t, undefined, github, () => assert.fail('must not push'), { TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: 'house-todo-list/issue-35/49627243051-1-implement.jsonl.gz' });
  assert.match(github.bodies[0].body, /check the workflow run\. The run's transcript should be kept as `house-todo-list\/issue-35\/49627243051-1-implement\.jsonl\.gz`; the job that keeps it says if it wasn't\.\n/);
});

test('a failed push posts the fixed comment instead of the agent\'s, still removes ready, and fails', async t => {
  const github = fakeGitHub();
  await assert.rejects(posting(t, plan(), github, () => { throw new Error('git push failed (exit code 1).'); }), /git push failed/);
  assert.deepEqual(github.requests, [`POST ${REPO}/issues/35/comments`, `DELETE ${REPO}/issues/35/labels/ready`]);
  assert.equal(github.bodies[0].body, `${POSTING_FAILED}\n\n<!-- factory-run kind=implement outcome=failed head=none -->`);
});

test('a 403 says to check the App\'s permissions, and ready is still removed', async t => {
  const github = fakeGitHub({ status: { [`POST ${REPO}/issues/35/comments`]: 403 } });
  await assert.rejects(posting(t, plan({ push: false, head: null, pr: null, outcome: null }), github), /403.*implementer App has the permission/);
  assert.deepEqual(github.requests, [`GET ${PULLS}`, `POST ${REPO}/issues/35/comments`, `DELETE ${REPO}/issues/35/labels/ready`]);
});

test('a failed label removal keeps the first error, and a bad checkout path still removes ready', async t => {
  const github = fakeGitHub({ status: { [`POST ${REPO}/issues/35/comments`]: 500, [`DELETE ${REPO}/issues/35/labels/ready`]: 500 } });
  await assert.rejects(posting(t, plan({ push: false, head: null, pr: null, outcome: null }), github), /returned 500 for POST.*Removing the ready label failed too/);
  const other = fakeGitHub();
  await assert.rejects(posting(t, plan(), other, () => {}, { FACTORY_REPO: 'relative' }), /FACTORY_REPO/);
  assert.deepEqual(other.requests, [`DELETE ${REPO}/issues/35/labels/ready`]);
});

test('the plan must have exactly the shape implement-plan writes', t => {
  assert.deepEqual(readPlan(planFile(t, plan()), 35), plan());
  const bad = [
    plan({ issue: 36 }), plan({ head: 'HEAD' }), plan({ push: false, head: null }), plan({ pr: { draft: 'no', body: null } }),
    plan({ pr: { draft: true, body: '' } }), plan({ comment: '' }), plan({ comment: 'x'.repeat(5001) }), plan({ outcome: 'finished' }),
  ];
  for (const each of bad) assert.throws(() => readPlan(planFile(t, each), 35), /isn't in the shape/, JSON.stringify(each).slice(0, 80));
});

function gitIn(dir, ...args) {
  const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('the push sends the planned commit without reading the checkout\'s config or hooks, and never forces', t => {
  const root = tempDir(t, 'implement-push-test-');
  const [work, remote, elsewhere] = ['work', 'remote.git', 'elsewhere.git'].map(name => path.join(root, name));
  gitIn(root, 'init', '-q', '--bare', remote);
  gitIn(root, 'init', '-q', '--bare', elsewhere);
  gitIn(root, 'init', '-q', work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
  gitIn(work, 'add', '-A');
  gitIn(work, 'commit', '-q', '-m', 'base');
  gitIn(work, 'push', '-q', remote, 'HEAD:refs/heads/main');
  fs.writeFileSync(path.join(work, 'a.txt'), 'b\n');
  gitIn(work, 'commit', '-q', '-am', 'work');
  const head = gitIn(work, 'rev-parse', 'HEAD');
  // What the agent's code could have planted: a redirect of the push URL and a pre-push hook.
  gitIn(work, 'config', `url.${elsewhere}.insteadOf`, remote);
  const marker = path.join(root, 'hook-ran');
  fs.writeFileSync(path.join(work, '.git/hooks/pre-push'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });

  pushBranch({ repo: work, head, branch: 'factory/issue-35', url: remote, token: 'app-token' });
  assert.equal(fs.existsSync(marker), false, 'the checkout\'s hook didn\'t run');
  assert.equal(gitIn(elsewhere, 'for-each-ref'), '', 'nothing went to the redirected URL');
  assert.equal(gitIn(remote, 'rev-parse', 'refs/heads/factory/issue-35'), head);

  gitIn(work, 'reset', '-q', '--hard', 'HEAD~1');
  fs.writeFileSync(path.join(work, 'a.txt'), 'c\n');
  gitIn(work, 'commit', '-q', '-am', 'rewritten');
  const rewritten = gitIn(work, 'rev-parse', 'HEAD');
  assert.throws(() => pushBranch({ repo: work, head: rewritten, branch: 'factory/issue-35', url: remote, token: 'app-token' }), /git push failed \(exit code 1\): .*rejected/s);
  assert.equal(gitIn(remote, 'rev-parse', 'refs/heads/factory/issue-35'), head);
});

test('every comment ends with a run marker saying the kind, outcome and pushed commit', async t => {
  const cases = [
    [plan(), {}, { kind: 'implement', outcome: 'done', head: SHA }],
    [plan({ outcome: 'too-big', pr: { draft: true, body: null } }), { FACTORY_RUN_KIND: 'fix' }, { kind: 'fix', outcome: 'too-big', head: SHA }],
    [plan({ push: false, head: null, pr: null, outcome: null }), {}, { kind: 'implement', outcome: 'failed', head: null }],
    [plan({ push: false, head: SHA, pr: null, outcome: null }), {}, { kind: 'implement', outcome: 'failed', head: null }],
    [plan({ pr: { draft: true, body: null }, outcome: null }), {}, { kind: 'implement', outcome: 'failed', head: SHA }],
    [stoppedPlan(35, 'the branch has a conflict with main'), {}, { kind: 'implement', outcome: 'failed', head: null }],
    ['not json', { FACTORY_RUN_KIND: 'fix' }, { kind: 'fix', outcome: 'failed', head: null }],
  ];
  for (const [thePlan, extra, expected] of cases) {
    const github = fakeGitHub({ openPulls: [{ number: 90, draft: true, node_id: 'PR_90' }] });
    await posting(t, thePlan, github, () => {}, extra);
    const comment = github.bodies[github.requests.indexOf(`POST ${REPO}/issues/35/comments`)];
    assert.deepEqual(readRunMarker(comment.body), expected);
  }
});

test('a fix run leaves ready alone, since any ready there now is the owner\'s, applied while it ran', async t => {
  for (const thePlan of [plan(), 'not json']) {
    const github = fakeGitHub();
    await posting(t, thePlan, github, () => {}, { FACTORY_RUN_KIND: 'fix' });
    assert.ok(!github.requests.some(request => request.includes('/labels/')), JSON.stringify(github.requests));
  }
});

test('a missing or unknown run kind fails before anything is posted, with no default', async t => {
  for (const kind of [undefined, '', 'repair']) {
    const github = fakeGitHub();
    await assert.rejects(posting(t, plan(), github, () => assert.fail('must not push'), { FACTORY_RUN_KIND: kind }), /FACTORY_RUN_KIND must be one of implement, fix/);
    assert.deepEqual(github.requests, []);
  }
});
