import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { post, prepare, testProblem } from '../holdout-tests.mjs';
import { select } from '../holdout-select.mjs';
import { blobSha, versionMark } from '../lib/holdout-files.mjs';
import { composeBody } from '../lib/spec-body.mjs';

const SCENARIOS = '# Holdout scenarios for issue 5: Add jobs\n\n### 1. A café\n\n- **Given** one\n\n### 2. Too long\n\n- **Given** two\n';
const FILE = 'tests/P/Issue5Tests.cs';
const START_FOLDER = process.cwd();
const COMMIT = 'c'.repeat(40);
const TOKEN = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz';
const DISPATCH = 'POST actions/workflows/holdouts.yml/dispatches';
const code = (...lines) => `using Xunit;\n\nnamespace P;\n\npublic sealed class Issue5Tests\n{\n${lines.map(line => `    ${line}\n`).join('')}}\n`;
const trait = number => `[Trait("Scenario", "${number}")]`;
const GOOD = code(trait(1), '// Not tested: scenario 2: the spec doesn\'t name the button.');
const marked = (text, scenarios = SCENARIOS) => `${versionMark(5, blobSha(scenarios))}\n${text}`;

const env = (overrides = {}) => ({
  GITHUB_API_URL: 'https://api', GITHUB_REPOSITORY: 'o/private', GITHUB_REPOSITORY_OWNER: 'o', GITHUB_TOKEN: 't', GITHUB_RUN_ID: '77', PRODUCT_REPOSITORY: 'o/product',
  ISSUE_NUMBER: '5', TEST_PROJECT: 'tests/P', OWNER_USER_IDS: '7', AGENT_OUTCOME: 'success', WITHHELD: 'none', BUILD_OUTCOME: 'success', PRODUCT_COMMIT: COMMIT, SECRET_VALUES: TOKEN, ...overrides,
});

/** The two repos: `main` and `branch` are the test file's text there, `pr` an open PR's number. */
function fakeGitHub({ main = null, branch = null, pr = null, prState = 'open', changed = [], refuse } = {}) {
  const sent = [];
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
  const contents = text => text === null ? reply(404) : reply(200, { sha: blobSha(text), content: Buffer.from(text).toString('base64') });
  return {
    sent,
    fetchImpl: async (url, { method = 'GET', body } = {}) => {
      const resource = url.replace('https://api/repos/o/', '').replace('private/', '');
      if (method !== 'GET') {
        sent.push({ call: `${method} ${resource}`, body: JSON.parse(body) });
        if (refuse && resource.includes(refuse)) return reply(409);
        return resource.endsWith('dispatches') ? reply(204) : reply(200, { number: 12 });
      }
      switch (resource) {
        case 'product/issues/5': return reply(200, { title: 'Add jobs', user: { id: 7 }, body: composeBody('The public rules.', 'Please') });
        case 'compare/aaa...bbb': return reply(200, { files: changed });
        case 'pulls?state=open&base=main&head=o:tests/issue-5': return reply(200, pr ? [{ number: pr }] : []);
        case `pulls/${pr}`: return reply(200, { state: prState });
        case `contents/${FILE}?ref=main`: return contents(main);
        case `contents/${FILE}?ref=tests/issue-5`: return contents(branch);
        case 'git/ref/heads/main': return reply(200, { object: { sha: 'main-commit' } });
        case 'git/ref/heads/tests/issue-5': return reply(404);
        default: throw new Error(`Unexpected read: ${resource}`);
      }
    },
  };
}

/** A checkout of the private repo, as the working folder for the test. */
function checkout(t, { scenarios = SCENARIOS, main = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-tests-'));
  process.chdir(root);
  t.after(() => { process.chdir(START_FOLDER); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync('tests/P', { recursive: true });
  fs.mkdirSync('scenarios');
  if (scenarios !== null) fs.writeFileSync('scenarios/issue-5.md', scenarios);
  if (main !== null) fs.writeFileSync(FILE, main);
  return { dir: '.factory/run', stateFile: path.join(root, 'state', 'state.json') };
}

/** Hands the test file over as it is in the checkout, and returns the folder post reads it from. */
function handOver() {
  const dir = path.resolve('handed-over');
  fs.mkdirSync(dir);
  if (fs.existsSync(FILE)) fs.copyFileSync(FILE, path.join(dir, path.basename(FILE)));
  return dir;
}

/** Prepares, writes the agent's test file and posts. */
async function write(t, state = {}, text = GOOD, overrides = {}) {
  const github = fakeGitHub(state);
  const where = checkout(t, state);
  const { stateHash } = await prepare({ ...where, env: env(), fetchImpl: github.fetchImpl });
  if (text !== null) fs.writeFileSync(FILE, text);
  const result = await post({ ...where, dir: handOver(), env: env({ STATE_HASH: stateHash, ...overrides }), fetchImpl: github.fetchImpl });
  return { ...result, sent: github.sent, calls: github.sent.map(({ call }) => call) };
}

test('new tests go in a PR the owner reviews, and a holdout run on its branch reports on them', async t => {
  const { passed, calls, sent } = await write(t);
  assert.equal(passed, true);
  assert.deepEqual(calls, ['POST git/refs', `PUT contents/${FILE}`, 'POST pulls', 'POST pulls/12/requested_reviewers', DISPATCH]);
  assert.match(sent[2].body.body, /- \*\*Scenario 2:\*\* the spec doesn't name the button\./);
  assert.deepEqual(sent[4].body, { ref: 'tests/issue-5', inputs: { request: 'tests-issue-5-77', sha: COMMIT, issue: '5', 'report-pr': '12' } });
});

test('the posted file is one the holdout run accepts for these scenarios', async t => {
  const { sent } = await write(t, {}, marked(GOOD, 'older scenarios'));
  const posted = Buffer.from(sent[1].body.content, 'base64').toString();
  assert.equal(posted, marked(GOOD), 'the old mark is replaced');
  const files = { 'scenarios/issue-5.md': SCENARIOS, [FILE]: posted };
  assert.equal(select({ ISSUE_NUMBER: '5', TEST_PROJECT: 'tests/P' }, file => files[file] ?? null).passed, true);
});

test('an open PR is continued from the owner\'s edits, with main merged in first', async t => {
  const branch = marked(GOOD, 'older scenarios');
  const { calls, sent } = await write(t, { pr: 3, branch, main: 'unused' }, null);
  assert.deepEqual(calls, ['POST merges', `PUT contents/${FILE}`, 'PATCH pulls/3', DISPATCH]);
  assert.equal(sent[1].body.sha, blobSha(branch));
  assert.match(Buffer.from(sent[1].body.content, 'base64').toString(), /doesn't name the button/);
});

test('an edit or a merge made while the agent ran stops the post', async t => {
  await assert.rejects(write(t, { pr: 3, branch: GOOD, refuse: 'contents/' }), /409 for PUT/);
  const merged = await write(t, { pr: 3, branch: GOOD, prState: 'closed' });
  assert.deepEqual([merged.passed, merged.calls], [false, []]);
});

test('approved tests that still fit open no PR', async t => {
  const { passed, calls } = await write(t, { main: marked(GOOD) });
  assert.deepEqual([passed, calls], [true, []]);
});

test('a push names its issue by the scenarios file it changed', async t => {
  const start = async (changed, scenarios) => {
    const where = checkout(t, { scenarios });
    const GITHUB_OUTPUT = path.resolve('output');
    const result = await prepare({
      ...where, env: env({ ISSUE_NUMBER: '', GITHUB_OUTPUT }), fetchImpl: fakeGitHub({ changed }).fetchImpl, readEvent: () => ({ before: 'aaa', after: 'bbb' }),
    });
    return [result.run, fs.readFileSync(GITHUB_OUTPUT, 'utf8').replace(/(?<=^state-hash=)[0-9a-f]{64}$/m, '<hash>')];
  };
  const file = (number, status = 'added') => ({ filename: `scenarios/issue-${number}.md`, status });
  assert.deepEqual(await start([file(5), { filename: 'README.md', status: 'modified' }]), [true, `run=true\nissue=5\nfile=${FILE}\nstate-hash=<hash>\n`]);
  assert.deepEqual(await start([file(5, 'removed')]), [false, 'run=false\n']);
  assert.deepEqual(await start([file(5)], 'None: too small.\n'), [false, 'run=false\n']);
  await assert.rejects(start([file(5), file(6)]), /issues 5, 6/);
});

test('post takes the handed-over file, and refuses a lost one or a state prepare didn\'t write', async t => {
  const where = checkout(t);
  const { stateHash } = await prepare({ ...where, env: env(), fetchImpl: fakeGitHub().fetchImpl });
  const dir = path.resolve('handed-over');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'Issue5Tests.cs'), GOOD);
  fs.writeFileSync(FILE, 'not this one');
  const posting = async overrides => {
    const github = fakeGitHub();
    const result = await post({ ...where, dir, env: env({ SECRET_VALUES: undefined, STATE_HASH: stateHash, ...overrides }), fetchImpl: github.fetchImpl });
    assert.equal(github.sent.length > 0, result.passed);
    return result.lines[0];
  };
  assert.match(await posting({}), /Opened PR #12/);
  assert.match(await posting({ WITHHELD: 'secret' }), /weren't handed over \(secret\)/);
  assert.match(await posting({ WITHHELD: undefined }), /weren't handed over \(lost\)/);
  assert.match(await posting({ BUILD_OUTCOME: 'failure' }), /don't compile/);
  for (const STATE_HASH of [undefined, '']) assert.match(await posting({ STATE_HASH }), /was changed on its way here/);
  fs.rmSync(path.join(dir, 'Issue5Tests.cs'));
  fs.symlinkSync(path.resolve('scenarios/issue-5.md'), path.join(dir, 'Issue5Tests.cs'));
  assert.match(await posting({}), /isn't a plain file/);
  fs.writeFileSync(where.stateFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(where.stateFile, 'utf8')), issue: 6 }));
  assert.match(await posting({}), /was changed on its way here/);
});

test('running only post again leaves the PR it opened alone', async t => {
  const where = checkout(t);
  const { stateHash } = await prepare({ ...where, env: env(), fetchImpl: fakeGitHub().fetchImpl });
  fs.writeFileSync(FILE, GOOD);
  const later = fakeGitHub({ pr: 12, branch: GOOD });
  assert.match((await post({ ...where, dir: handOver(), env: env({ STATE_HASH: stateHash }), fetchImpl: later.fetchImpl })).lines[0], /PR #12 is already open/);
  assert.deepEqual(later.sent, []);
});

test('scenarios that aren\'t on main are refused', async t => {
  await assert.rejects(prepare({ ...checkout(t, { scenarios: null }), env: env(), fetchImpl: fakeGitHub().fetchImpl }), /no approved scenarios/);
});

test('every scenario needs a test or a reason, in a class the holdout run finds', () => {
  const problem = text => testProblem(text, { issue: 5, scenarios: SCENARIOS });
  assert.equal(problem(code(trait(1), trait(2), trait(2))), null);
  assert.match(problem(code(trait(1))), /no test for scenario 2, and no reason/);
  assert.match(problem(code(trait(1), '// Not tested: scenario 2:')), /the PR would leave it out/);
  assert.match(problem(code(trait(1), trait(2), trait(3))), /don't exist: 3/);
  assert.match(problem(code('// Not tested: scenario 1: a.', '// Not tested: scenario 2: b.')), /no scenario could be tested:\n1: a\.\n2: b\./);
  assert.match(problem(code(trait(1), `// ${trait(2)}`)), /no test for scenario 2/);
  assert.match(problem(code(trait(1), `/* ${trait(2)} */`)), /no test for scenario 2/);
  assert.match(problem(code(trait(1), 'public class Nested', '{', trait(2), '}')), /more than one class/);
  assert.match(problem(`${code(trait(1))}\npublic class Other\n{\n${trait(2)}\n}\n`), /more than one class/);
  assert.match(problem(code(trait(1), trait(2), '[Fact(Skip = "later")]')), /skips/);
  assert.match(problem(code(trait(1), trait(2)).replace('Issue5Tests', 'Issue55Tests')), /no class Issue5Tests/);
  assert.match(problem(code(trait(1), trait(2)).replace('namespace P;', '')), /no class Issue5Tests in a namespace/);
});

test('a scenario tested only in part lists the rest in the PR', async t => {
  const part = '// Not tested: scenario 1, the Helper role: the app has no Helper.';
  const { passed, sent } = await write(t, {}, code(part, trait(1), trait(2)));
  assert.equal(passed, true);
  assert.match(sent.find(({ body }) => body?.title).body.body, /## Not tested\n\n- \*\*Scenario 1, the Helper role:\*\* the app has no Helper\.\n/);

  const problem = (...lines) => testProblem(code(...lines), { issue: 5, scenarios: SCENARIOS });
  assert.match(problem(part, trait(2)), /no test for scenario 1/);
  for (const line of ['// Not tested: the Helper role.', '// not tested: scenario 1: why', '// Not tested: scenario 1 (the Helper role): why', 'Act(); // Not tested: scenario 1: why']) {
    assert.match(problem(line, trait(1), trait(2)), /the PR would leave it out/, line);
  }
});

test('a failed run, a failed build or a bad file posts nothing', async t => {
  const cases = [
    [GOOD, { AGENT_OUTCOME: 'failure' }, /agent didn't run, failed/],
    [GOOD, { BUILD_OUTCOME: 'failure' }, /don't compile/],
    [GOOD, { BUILD_OUTCOME: '' }, /don't compile/],
    [null, {}, /wrote no test file/],
    [`${GOOD}// ${TOKEN}\n`, {}, /looked like it held/],
    [code(trait(1)), {}, /no test for scenario 2/],
  ];
  for (const [text, overrides, reason] of cases) {
    const { passed, lines, calls } = await write(t, {}, text, overrides);
    assert.deepEqual([passed, calls], [false, []]);
    assert.match(lines[0], reason);
  }
});
