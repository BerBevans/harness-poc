import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packFiles } from '../pack-files.mjs';
import { AGENT_FILES, run } from '../spec-post.mjs';

const SCRIPT = fileURLToPath(new URL('../pack-files.mjs', import.meta.url));
const NAMES = AGENT_FILES.slice(1);
const TOKEN = 'a-token-shaped-like-nothing-known';
const FILES = { 'input.md': '# Issue', 'spec.md': '## Summary', 'comment.md': 'First round.', 'outcome.json': '{ "outcome": "complete", "estimatedLines": 200 }' };

function round(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const runFolder = path.join(repo, '.factory/run');
  fs.mkdirSync(runFolder, { recursive: true });
  for (const [name, text] of Object.entries({ ...FILES, ...files })) if (text !== null) fs.writeFileSync(path.join(runFolder, name), text);
  return { repo, runFolder, folder: path.join(root, 'round') };
}
const give = ({ repo, folder }) => packFiles({ repo, folder, names: NAMES, secretValues: [TOKEN] }).withheld;

/** Posts what was handed over, as the second job does, and returns the calls made to GitHub. */
async function post(folder, env = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ method: options.method ?? 'GET', body: options.body && JSON.parse(options.body).body });
    return { ok: true, json: async () => ({ body: 'The ask.' }) };
  };
  await run({ dir: folder, env: { AGENT_OUTCOME: 'success', WITHHELD: 'none', ISSUE_NUMBER: '4', GITHUB_API_URL: 'https://api.test', GITHUB_REPOSITORY: 'o/r', ...env }, fetchImpl });
  return calls;
}

test('the three files are handed over without the input, and the other job posts them', async t => {
  const r = round(t);
  assert.equal(give(r), 'none');
  assert.deepEqual(fs.readdirSync(r.folder).sort(), ['comment.md', 'outcome.json', 'spec.md']);
  assert.deepEqual((await post(r.folder)).map(call => call.method), ['GET', 'PATCH', 'POST']);
});

test('nothing is copied when a file holds a secret, by value or by shape', t => {
  for (const [name, text] of [['spec.md', TOKEN], ['comment.md', `x ${TOKEN}`], ['outcome.json', TOKEN], ['spec.md', 'ghs_0123456789abcdefghijklmnopqrstuvwxyz']]) {
    const r = round(t, { [name]: text });
    assert.equal(give(r), 'secret', name);
    assert.equal(fs.existsSync(r.folder), false, name);
  }
});

test('an unexpected file, a link or a folder in place of a file stops the handover', t => {
  const planted = {
    'an extra file': r => fs.writeFileSync(path.join(r.runFolder, 'notes.txt'), 'x'),
    'a link': r => { fs.rmSync(path.join(r.runFolder, 'spec.md')); fs.symlinkSync('/etc/hostname', path.join(r.runFolder, 'spec.md')); },
    'a folder': r => { fs.rmSync(path.join(r.runFolder, 'spec.md')); fs.mkdirSync(path.join(r.runFolder, 'spec.md')); },
    'a linked run folder': r => { fs.renameSync(r.runFolder, `${r.repo}/elsewhere`); fs.symlinkSync(`${r.repo}/elsewhere`, r.runFolder); },
  };
  for (const [what, plant] of Object.entries(planted)) {
    const r = round(t);
    plant(r);
    assert.equal(give(r), 'unusable', what);
    assert.equal(fs.existsSync(r.folder), false, what);
  }
});

test('a file outside the run folder is handed over by its own name, and never through a link', t => {
  const file = 'tests/P/Issue5Tests.cs';
  const cases = {
    none: repo => fs.writeFileSync(path.join(repo, file), 'class'),
    empty: () => {},
    secret: repo => fs.writeFileSync(path.join(repo, file), TOKEN),
    unusable: repo => fs.mkdirSync(path.join(repo, file)),
  };
  for (const [answer, write] of Object.entries(cases)) {
    const r = round(t, { 'spec.md': null, 'comment.md': null, 'outcome.json': null });
    fs.mkdirSync(path.join(r.repo, 'tests/P'), { recursive: true });
    write(r.repo);
    assert.equal(packFiles({ repo: r.repo, folder: r.folder, names: [file], secretValues: [TOKEN] }).withheld, answer);
    assert.deepEqual(fs.existsSync(r.folder) ? fs.readdirSync(r.folder) : [], answer === 'none' ? ['Issue5Tests.cs'] : []);
  }
  const r = round(t, { 'spec.md': null, 'comment.md': null, 'outcome.json': null });
  fs.mkdirSync(path.join(r.repo, 'elsewhere'));
  fs.writeFileSync(path.join(r.repo, 'elsewhere/Issue5Tests.cs'), 'class');
  fs.mkdirSync(path.join(r.repo, 'tests'));
  fs.symlinkSync(path.join(r.repo, 'elsewhere'), path.join(r.repo, 'tests/P'));
  assert.equal(packFiles({ repo: r.repo, folder: r.folder, names: [file], secretValues: [] }).withheld, 'unusable');
});

test('a missing or invalid file is handed over as it is, so the comment can say what was wrong', async t => {
  for (const [files, problem] of [[{ 'spec.md': null }, /didn't write spec\.md/], [{ 'outcome.json': '{ "outcome": "complete", "estimatedLines": 500 }' }, /over the 400-line aim/]]) {
    const r = round(t, files);
    assert.equal(give(r), 'none');
    const calls = await post(r.folder);
    assert.deepEqual(calls.map(call => call.method), ['POST']);
    assert.match(calls[0].body, problem);
  }
});

test('a round with none of its files is withheld, and the comment says so', async t => {
  const r = round(t, { 'spec.md': null, 'comment.md': null, 'outcome.json': null });
  assert.equal(give(r), 'empty');
  assert.match((await post(r.folder, { WITHHELD: 'empty' }))[0].body, /didn't write spec\.md, comment\.md or outcome\.json/);
});

test('the command looks for the secrets it is given, and writes its answer for the workflow', t => {
  for (const [files, answer] of [[{}, 'none'], [{ 'spec.md': 'a-header-password-9' }, 'secret']]) {
    const r = round(t, files);
    const output = path.join(r.repo, 'output');
    const ran = spawnSync(process.execPath, [SCRIPT, r.repo, r.folder, ...NAMES], { encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_OUTPUT: output, SECRET_VALUES: `${TOKEN}\nx-key=a-header-password-9\n` } });
    assert.equal(ran.status, 0, ran.stdout);
    assert.equal(fs.readFileSync(output, 'utf8'), `withheld=${answer}\n`);
  }
});

test('the posting job checks the files again, since the agent\'s job could have handed over anything', async t => {
  const r = round(t);
  give(r);
  fs.rmSync(path.join(r.folder, 'spec.md'));
  fs.symlinkSync('/etc/hostname', path.join(r.folder, 'spec.md'));
  assert.match((await post(r.folder))[0].body, /spec\.md isn't a plain file/);
  fs.rmSync(path.join(r.folder, 'spec.md'));
  fs.writeFileSync(path.join(r.folder, 'spec.md'), 'ghs_0123456789abcdefghijklmnopqrstuvwxyz');
  assert.match((await post(r.folder))[0].body, /held a GitHub token, so nothing was posted/);
});

test('withheld files get a fixed comment, whatever the agent\'s job answered', async t => {
  const r = round(t);
  give(r);
  for (const [WITHHELD, problem] of [['secret', /held a secret/], ['unusable', /shouldn't have/], ['lost', /weren't handed over/], ['', /weren't handed over/], ['toString', /weren't handed over/]]) {
    const calls = await post(r.folder, { WITHHELD });
    assert.deepEqual(calls.map(call => call.method), ['POST'], WITHHELD);
    assert.match(calls[0].body, problem);
  }
});
