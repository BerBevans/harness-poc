import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_SCENARIOS, changeNote, post, prepare, scenarioProblem } from '../holdout-draft.mjs';
import { composeBody } from '../lib/spec-body.mjs';

const OWNER = 7;
const SPEC = '## Summary\n\nA title is **at most 200 characters** long,\nand can\'t be blank.';
const TOKEN = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz';
const scenario = (number, rule = 'A title is at most 200 characters long') =>
  `### ${number}. Case ${number}\n\n- **Rule:** "${rule}"\n- **Given** an owner\n- **When** they add a job\n- **Then** it's refused`;
const fileText = text => `# Holdout scenarios for issue 5: Add jobs\n\n${text}\n`;

const env = (overrides = {}) => ({
  GITHUB_API_URL: 'https://api', GITHUB_REPOSITORY: 'o/private', GITHUB_REPOSITORY_OWNER: 'o', GITHUB_TOKEN: 't', PRODUCT_REPOSITORY: 'o/product',
  ISSUE_NUMBER: '5', OWNER_USER_IDS: String(OWNER), AUTOMATIC: 'false', AGENT_OUTCOME: 'success', WITHHELD: 'none', SECRET_VALUES: TOKEN, ...overrides,
});

/** The two repos: `main` and `branch` are the scenario file's text there, `pr` an open PR's number. */
function fakeGitHub({ issue = {}, main = null, branch = null, pr = null, leftover = false, prState = 'open', refuse } = {}) {
  const sent = [];
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const contents = (text, sha) => text === null ? reply(404) : reply(200, { sha, content: Buffer.from(text).toString('base64') });
  return {
    sent,
    fetchImpl: async (url, { method = 'GET', body } = {}) => {
      const resource = url.replace('https://api/repos/o/', '');
      if (method !== 'GET') {
        sent.push({ call: `${method} ${resource.replace('private/', '')}`, body: JSON.parse(body) });
        return refuse && resource.includes(refuse) ? reply(409) : reply(200, { number: 12 });
      }
      switch (resource) {
        case 'product/issues/5': return reply(200, { title: 'Add jobs', user: { id: OWNER }, body: composeBody(SPEC, 'Jobs please'), ...issue });
        case 'private/pulls?state=open&base=main&head=o:scenarios/issue-5': return reply(200, pr ? [{ number: pr }] : []);
        case `private/pulls/${pr}`: return reply(200, { state: prState });
        case 'private/contents/scenarios/issue-5.md?ref=main': return contents(main, 'main-file');
        case 'private/contents/scenarios/issue-5.md?ref=scenarios/issue-5': return contents(branch, 'branch-file');
        case 'private/git/ref/heads/main': return reply(200, { object: { sha: 'main-commit' } });
        case 'private/git/ref/heads/scenarios/issue-5': return leftover ? reply(200, {}) : reply(404);
        default: throw new Error(`Unexpected read: ${resource}`);
      }
    },
  };
}

const folders = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-draft-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { dir: path.join(root, 'run'), stateFile: path.join(root, 'state', 'state.json') };
};

/** Prepares, writes the agent's files and posts. */
async function draft(t, github, files = {}, overrides = {}) {
  const where = folders(t);
  const prepared = await prepare({ ...where, env: env(), fetchImpl: github.fetchImpl });
  assert.equal(prepared.run, true);
  const all = { 'scenarios.md': scenario(1), 'gaps.md': 'None.', ...files };
  for (const [name, text] of Object.entries(all)) if (text !== null) fs.writeFileSync(path.join(where.dir, name), text);
  return post({ ...where, env: env({ STATE_HASH: prepared.stateHash, ...overrides }), fetchImpl: github.fetchImpl });
}
const calls = github => github.sent.map(({ call }) => call);

test('a first draft goes on a new branch from main, in a PR the owner is asked to review', async t => {
  const github = fakeGitHub();
  const result = await draft(t, github, { 'gaps.md': '- What happens to a title of only spaces?' });
  assert.equal(result.passed, true);
  assert.deepEqual(calls(github), ['POST git/refs', 'PUT contents/scenarios/issue-5.md', 'POST pulls', 'POST pulls/12/requested_reviewers']);
  assert.deepEqual(github.sent[0].body, { ref: 'refs/heads/scenarios/issue-5', sha: 'main-commit' });
  const { content, sha, branch } = github.sent[1].body;
  assert.deepEqual([Buffer.from(content, 'base64').toString(), sha, branch], [fileText(scenario(1)), undefined, 'scenarios/issue-5']);
  assert.match(github.sent[2].body.body, /only spaces/);
  assert.deepEqual(github.sent[3].body, { reviewers: ['o'] });
});

test('the input holds the spec without the original request, and the current scenarios', async t => {
  const where = folders(t);
  await prepare({ ...where, env: env(), fetchImpl: fakeGitHub({ pr: 3, branch: 'Edited by hand', main: 'Old' }).fetchImpl });
  const input = fs.readFileSync(path.join(where.dir, 'input.md'), 'utf8');
  assert.match(input, /at most 200 characters/);
  assert.match(input, /Edited by hand/);
  assert.doesNotMatch(input, /Jobs please|Old/);
});

test('a redraft of an open PR replaces only the version it read, and updates the PR', async t => {
  const github = fakeGitHub({ pr: 3, branch: fileText(scenario(2)) });
  assert.equal((await draft(t, github)).passed, true);
  assert.deepEqual(calls(github), ['PUT contents/scenarios/issue-5.md', 'PATCH pulls/3', 'POST issues/3/comments']);
  assert.equal(github.sent[0].body.sha, 'branch-file');
  assert.match(github.sent[2].body.body, /- Added: 1\n- Removed: 2$/);
});

test('a redraft says which scenarios it added, changed or removed', () => {
  const before = [scenario(1), scenario(2), scenario(3)].join('\n\n');
  const after = [scenario(1), scenario(2).replace('an owner', 'a helper'), scenario(4)].join('\n\n');
  assert.match(changeNote(before, after), /\n\n- Added: 4\n- Changed: 2\n- Removed: 3$/);
  assert.match(changeNote(`My note\n\n${before}`, after), /- Removed: 3\n- Changed: the text outside the numbered scenarios$/);
  assert.match(changeNote(scenario(1), 'None: too small to test.'), /- Removed: 1\n- Changed: the text outside/);
});

test('a PR merged or closed while the agent ran isn\'t written to', async t => {
  const github = fakeGitHub({ pr: 3, branch: fileText(scenario(2)), prState: 'closed' });
  const result = await draft(t, github);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /PR #3 was merged or closed/);
  assert.deepEqual(github.sent, []);
});

test('the run output tells the workflow whether to start the agent', async t => {
  const approved = fileText(scenario(2));
  for (const [state, expected] of [[{}, 'true'], [{ main: approved }, 'false'], [{ main: approved, branch: approved, pr: 3 }, 'true']]) {
    const where = folders(t);
    const GITHUB_OUTPUT = path.join(path.dirname(where.dir), 'output');
    await prepare({ ...where, env: env({ AUTOMATIC: 'true', GITHUB_OUTPUT }), fetchImpl: fakeGitHub(state).fetchImpl });
    assert.match(fs.readFileSync(GITHUB_OUTPUT, 'utf8'), new RegExp(`^run=${expected}\nstate-hash=${expected === 'true' ? '[0-9a-f]{64}' : ''}\n$`), JSON.stringify(state));
  }
});

test('post refuses files that weren\'t handed over, and a state prepare didn\'t write', async t => {
  const where = folders(t);
  const { stateHash } = await prepare({ ...where, env: env(), fetchImpl: fakeGitHub().fetchImpl });
  fs.writeFileSync(path.join(where.dir, 'scenarios.md'), scenario(1));
  fs.writeFileSync(path.join(where.dir, 'gaps.md'), 'None.');
  const posting = async overrides => {
    const github = fakeGitHub();
    const result = await post({ ...where, env: env({ SECRET_VALUES: undefined, STATE_HASH: stateHash, ...overrides }), fetchImpl: github.fetchImpl });
    assert.equal(github.sent.length > 0, result.passed);
    return result.lines[0];
  };
  assert.match(await posting({}), /Opened PR #12/);
  assert.match(await posting({ WITHHELD: 'secret' }), /weren't handed over \(secret\)/);
  for (const WITHHELD of [undefined, '', 'lost', 'toString', 'x\n::notice::y']) assert.match(await posting({ WITHHELD }), /weren't handed over \(lost\), as the log of its job or this one says\.$/);
  for (const STATE_HASH of [undefined, '']) assert.match(await posting({ STATE_HASH }), /was changed on its way here/);
  const state = JSON.parse(fs.readFileSync(where.stateFile, 'utf8'));
  fs.writeFileSync(where.stateFile, JSON.stringify({ ...state, issue: 6 }));
  assert.match(await posting({}), /was changed on its way here/);
});

test('running only post again leaves the PR it opened alone', async t => {
  const github = fakeGitHub();
  const where = folders(t);
  const { stateHash } = await prepare({ ...where, env: env(), fetchImpl: github.fetchImpl });
  fs.writeFileSync(path.join(where.dir, 'scenarios.md'), scenario(1));
  fs.writeFileSync(path.join(where.dir, 'gaps.md'), 'None.');
  const later = fakeGitHub({ pr: 12, branch: fileText(scenario(2)), leftover: true });
  const again = await post({ ...where, env: env({ STATE_HASH: stateHash }), fetchImpl: later.fetchImpl });
  assert.match(again.lines[0], /PR #12 is already open/);
  assert.deepEqual(later.sent, []);
});

test('an edit made while the agent ran stops the redraft', async t => {
  const github = fakeGitHub({ pr: 3, branch: fileText(scenario(2)), refuse: 'contents/' });
  await assert.rejects(draft(t, github), /returned 409 for PUT/);
  assert.equal(github.sent.length, 1, 'nothing after the refused write');
});

test('approved scenarios are left alone by the spec workflow, and redrafted when the owner asks', async t => {
  const approved = { main: fileText(scenario(2)), leftover: true };
  const github = fakeGitHub(approved);
  const automatic = await prepare({ ...folders(t), env: env({ AUTOMATIC: 'true' }), fetchImpl: github.fetchImpl });
  assert.deepEqual([automatic.passed, automatic.run], [true, false]);

  assert.equal((await draft(t, github)).passed, true);
  assert.equal(calls(github)[0], 'PATCH git/refs/heads/scenarios/issue-5', 'a branch left by a closed PR starts again from main');
  assert.deepEqual(github.sent[0].body, { sha: 'main-commit', force: true });
  assert.equal(github.sent[1].body.sha, 'main-file');
});

test('approved scenarios that still fit open no PR, but a gap is still reported', async t => {
  const github = fakeGitHub({ main: fileText(scenario(1)) });
  assert.equal((await draft(t, github)).passed, true);
  const gaps = await draft(t, github, { 'gaps.md': '- Blank titles\n- Long ones' });
  assert.equal(gaps.passed, false);
  assert.match(gaps.lines[0], /^::error::.*- Blank titles%0A- Long ones$/);
  assert.deepEqual(github.sent, []);
});

test('an issue the owner didn\'t open, without a spec, or that is a PR is refused', async t => {
  for (const [issue, reason] of [[{ user: { id: 8 } }, /opened by the owner/], [{ body: 'Jobs please' }, /no spec/], [{ pull_request: {} }, /pull request/]]) {
    await assert.rejects(prepare({ ...folders(t), env: env(), fetchImpl: fakeGitHub({ issue }).fetchImpl }), reason);
  }
  await assert.rejects(prepare({ ...folders(t), env: env({ ISSUE_NUMBER: '5/../6' }), fetchImpl: fakeGitHub().fetchImpl }), /ISSUE_NUMBER/);
});

test('a failed run or a bad file posts nothing', async t => {
  const cases = [
    [{}, { AGENT_OUTCOME: 'failure' }, /agent didn't run, failed/],
    [{ 'gaps.md': null }, {}, /didn't write gaps\.md/],
    [{ 'notes.md': 'x' }, {}, /something other than its two files/],
    [{ 'gaps.md': ' ' }, {}, /empty/],
    [{ 'gaps.md': TOKEN }, {}, /looked like it held/],
    [{ 'scenarios.md': 'Some prose.' }, {}, /no numbered scenarios/],
  ];
  for (const [files, overrides, reason] of cases) {
    const github = fakeGitHub();
    const result = await draft(t, github, files, overrides);
    assert.equal(result.passed, false);
    assert.match(result.lines[0], reason);
    assert.deepEqual(github.sent, []);
  }
});

test('each scenario needs its parts and a quote from the public spec, whatever its formatting', () => {
  const problem = (text, current = null) => scenarioProblem(text, { spec: SPEC, current });
  const many = count => Array.from({ length: count }, (_, i) => scenario(i + 1)).join('\n\n');
  assert.equal(problem(many(MAX_SCENARIOS)), null);
  assert.equal(problem(scenario(1, 'characters long, and can’t be blank.')), null, 'across a line break, with a curly apostrophe');
  const spoken = quote => scenarioProblem(scenario(1, quote), { spec: 'With no jobs, the page says "No jobs yet." and nothing else.', current: null });
  assert.equal(spoken('the page says "No jobs yet." and nothing else'), null, 'with quotation marks inside');
  assert.equal(spoken('the page says \\"No jobs yet.\\" and nothing else'), null, 'with escaped quotation marks inside');
  assert.match(spoken('the page says \\"No jobs.\\" and nothing else'), /isn't in the public spec/);
  assert.equal(problem('None: the change can\'t be seen from outside.'), null);
  assert.match(problem('None:'), /no numbered scenarios/);
  assert.match(problem(`None: too small.\n\n${scenario(1)}`), /then listed some/);
  assert.match(problem(many(MAX_SCENARIOS + 1)), /over the limit of 5/);
  assert.equal(problem(many(MAX_SCENARIOS + 1), many(MAX_SCENARIOS + 1)), null, 'the owner\'s own additions stay');
  assert.match(problem(`${scenario(1)}\n\n${scenario(1)}`), /same number/);
  assert.match(problem(`${scenario(1)}\n\n${scenario(2).replace('- **Then** it\'s refused', '')}`), /scenario 2 has no Then/);
  assert.match(problem(scenario(1, 'A title')), /doesn't quote/);
  assert.match(problem(scenario(1, 'Two jobs can\'t share a title')), /isn't in the public spec/);
});
