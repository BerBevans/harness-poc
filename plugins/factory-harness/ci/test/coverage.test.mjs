import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { FORMAT, compare, figure, findBaseline, measure, parseCobertura, rate, readChanges, repoPath, unmeasuredResult } from '../coverage.mjs';

// A Cobertura report shaped like the one the Microsoft collector writes, with each line listed
// under its method and again under its class.
function cobertura(packages) {
  const line = ([number, hits, branches]) => branches
    ? `<line number="${number}" hits="${hits}" branch="True" condition-coverage="50% (${branches})"><conditions><condition number="0" type="jump" coverage="50%" /></conditions></line>`
    : `<line number="${number}" hits="${hits}" branch="False" />`;
  const classes = files => Object.entries(files).map(([file, lines]) =>
    `<class name="C" filename="${file}"><methods><method name="M"><lines>${lines.map(line).join('')}</lines></method></methods>` +
    `<lines>${lines.map(line).join('')}</lines></class>`).join('');
  return `<?xml version="1.0"?><coverage line-rate="1"><packages>${Object.entries(packages).map(([name, files]) =>
    `<package name="${name}"><classes>${classes(files)}</classes></package>`).join('')}</packages></coverage>`;
}

const fig = (lines, branches = [0, 0]) =>
  ({ lines: { covered: lines[0], valid: lines[1] }, branches: { covered: branches[0], valid: branches[1] } });
const totals = f => ({ lines: f.lines, branches: f.branches });

test('parses each class line once, with its branches, from the named assemblies only', () => {
  const xml = cobertura({
    App: { '/r/src/App/A.cs': [[5, 1], [7, 1, '2/4'], [8, 0]] },
    'App.UnitTests': { '/r/tests/ATests.cs': [[3, 1]] },
  });
  assert.deepEqual(parseCobertura(xml, new Set(['app'])), [
    { file: '/r/src/App/A.cs', line: 5, hits: 1, branchesCovered: 0, branches: 0 },
    { file: '/r/src/App/A.cs', line: 7, hits: 1, branchesCovered: 2, branches: 4 },
    { file: '/r/src/App/A.cs', line: 8, hits: 0, branchesCovered: 0, branches: 0 },
  ]);
});

test('a line any test project covered counts as covered, and each line is kept', () => {
  const assemblies = new Set(['app']);
  const first = parseCobertura(cobertura({ App: { 'A.cs': [[1, 1], [2, 0, '1/2']] } }), assemblies);
  const second = parseCobertura(cobertura({ App: { 'A.cs': [[1, 0], [2, 3, '2/2']] } }), assemblies);
  assert.deepEqual(figure([...first, ...second]), { ...fig([2, 2], [2, 2]), files: { 'A.cs': { 1: [1, 0, 0], 2: [1, 2, 2] } } });
});

test('report paths are stored relative to the repo, and a path outside it is refused', () => {
  assert.equal(repoPath('/r/src/App/A.cs', '/r'), 'src/App/A.cs');
  assert.equal(repoPath('src/App/A.cs', '/r'), 'src/App/A.cs');
  assert.throws(() => repoPath('/elsewhere/A.cs', '/r'), /outside the repo at \/r/);
});

const record = (name, isTestProject = false) =>
  ({ path: path.resolve(`/r/src/${name}/${name}.csproj`), isTestProject, assemblyName: name });

// A results folder laid out as run-tests.mjs writes it: one folder per test project.
function resultsFolder(t, reports) {
  const results = fs.mkdtempSync(path.join(os.tmpdir(), 'coverage-'));
  t.after(() => fs.rmSync(results, { recursive: true, force: true }));
  for (const [testProject, xml] of Object.entries(reports)) {
    fs.mkdirSync(path.join(results, testProject, 'run-1'), { recursive: true });
    fs.writeFileSync(path.join(results, testProject, 'run-1', 'x.cobertura.xml'), xml);
  }
  return results;
}

test('core code counts unit tests only, and adapter code integration tests only', t => {
  const results = resultsFolder(t, {
    'App.UnitTests': cobertura({ App: { '/r/src/A.cs': [[1, 1], [2, 0]] }, 'App.Adapters': { '/r/src/D.cs': [[1, 1], [2, 1]] } }),
    'App.IntegrationTests': cobertura({ App: { '/r/src/A.cs': [[1, 1], [2, 1]] }, 'App.Adapters': { '/r/src/D.cs': [[1, 1], [2, 0]] } }),
    'App.ArchitectureTests': cobertura({ App: { '/r/src/A.cs': [[2, 1]] } }),
  });
  const records = [record('App'), record('App.Adapters'), record('App.UnitTests', true),
    record('App.IntegrationTests', true), record('App.ArchitectureTests', true)];

  const { figure: result, unmeasured } = measure({ records, results, root: '/r' });
  assert.equal(result.format, FORMAT, 'a measured figure says it has per-line data');
  assert.equal(FORMAT, 2);
  assert.deepEqual(totals(result.core), fig([1, 2]));
  assert.deepEqual(result.core.files, { 'src/A.cs': { 1: [1, 0, 0], 2: [0, 0, 0] } });
  assert.deepEqual(totals(result.adapters), fig([1, 2]));
  assert.deepEqual(unmeasured, []);
});

test('a repo with no adapter projects has no adapter figure', t => {
  const results = resultsFolder(t, { 'App.UnitTests': cobertura({ App: { 'A.cs': [[1, 1]] } }) });
  const { figure: result } = measure({ records: [record('App'), record('App.UnitTests', true)], results, root: '/r' });
  assert.deepEqual(totals(result.core), fig([1, 1]));
  assert.equal(result.adapters, null);
});

test('a project no test of the right kind loads is named, even if another kind loads it', t => {
  const results = resultsFolder(t, {
    'App.UnitTests': cobertura({ App: { 'A.cs': [[1, 1]] }, 'App.Adapters': { 'D.cs': [[1, 1]] } }),
    'App.ArchitectureTests': cobertura({ App: { 'A.cs': [[1, 0]] }, Orphan: { 'O.cs': [[1, 0]] } }),
  });
  const records = [record('App'), record('App.Adapters'), record('Orphan'),
    record('App.UnitTests', true), record('App.ArchitectureTests', true)];

  const { unmeasured } = measure({ records, results, root: '/r' });
  assert.deepEqual(unmeasured.map(r => r.assemblyName), ['Orphan', 'App.Adapters']);

  const failed = unmeasuredResult(unmeasured);
  assert.equal(failed.passed, false);
  assert.match(failed.lines[0], /Orphan\.csproj::Orphan has no coverage: no unit test loads it\./);
  assert.match(failed.lines[1], /App\.Adapters has no coverage: no integration test loads it\./);
  assert.match(failed.lines.at(-1), /architecture and UI tests count towards neither/);
  assert.equal(unmeasuredResult([]), null);
});

test('a test project with no coverage report is an error, not a pass', t => {
  const results = resultsFolder(t, {});
  assert.throws(() => measure({ records: [record('App'), record('App.UnitTests', true)], results, root: '/r' }),
    /No coverage report for App\.UnitTests/);
});

test('code with no branches is fully branch-covered', () => {
  assert.equal(rate({ covered: 0, valid: 0 }), 100);
});

// A group's figure from its lines, given as { file: { line: [covered, branches covered, branches] } }.
const group = files => {
  const all = Object.values(files).flatMap(lines => Object.values(lines));
  const sum = index => all.reduce((total, line) => total + line[index], 0);
  return { lines: { covered: sum(0), valid: all.length }, branches: { covered: sum(1), valid: sum(2) }, files };
};
const figures = (core, adapters = null) => ({ format: FORMAT, core, adapters, commit: 'b'.repeat(40) });
const changes = (lines = {}, missing = []) =>
  ({ lines: new Map(Object.entries(lines).map(([file, added]) => [file, new Set(added)])), missing: new Set(missing) });
// Ten covered lines in src/A.cs, then the given lines.
const tenCovered = (extra = {}) => ({ 'src/A.cs': { ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, [1, 0, 0]])), ...extra } });
const check = ({ now, before = figures(group(now)), changed, touched = new Set() }) =>
  compare({ current: figures(group(now)), baseline: before, changes: changed, touched });

test('changed lines pass at 90% covered, and each one short of it is named when they fail', () => {
  const lines = Array.from({ length: 10 }, (_, i) => i + 1);
  assert.equal(check({ now: tenCovered({ 10: [0, 0, 0] }), changed: changes({ 'src/A.cs': lines }) }).passed, true);

  const failed = check({ now: tenCovered({ 9: [0, 0, 0], 10: [0, 0, 0] }), changed: changes({ 'src/A.cs': lines }) });
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.lines.slice(0, 3), [
    '::error::Core code: 80.00% of the changed lines are covered, below 90%.',
    "::error file=src/A.cs,line=9::This changed line isn't covered.",
    "::error file=src/A.cs,line=10::This changed line isn't covered.",
  ]);
  assert.match(failed.lines.join('\n'), /Changed lines: line 80\.00% \(8\/10\)/);
  assert.match(failed.lines.at(-1), /Add tests that reach the lines this PR adds or changes/);
});

test('changed lines need 80% of their branches covered', () => {
  const changed = changes({ 'src/A.cs': [1, 2] });
  assert.equal(check({ now: { 'src/A.cs': { 1: [1, 3, 4], 2: [1, 1, 1] } }, changed }).passed, true);
  const failed = check({ now: { 'src/A.cs': { 1: [1, 2, 4], 2: [1, 1, 1] } }, changed });
  assert.equal(failed.lines[0], '::error::Core code: 60.00% of the changed branches are covered, below 80%.');
  assert.equal(failed.lines[1], '::error file=src/A.cs,line=1::2 of 4 branches on this changed line are covered.');
});

test('only measured lines count: tests, comments and unchanged code don\'t', () => {
  const changed = changes({ 'tests/ATests.cs': [1, 2], 'src/A.cs': [40] });
  const result = check({ now: { 'src/A.cs': { 1: [0, 0, 0] } }, changed });
  assert.equal(result.passed, true, result.lines.join('\n'));
});

test('each group is judged on its own changed lines', () => {
  const current = figures(group(tenCovered()), group({ 'src/D.cs': { 1: [0, 0, 0] } }));
  const result = compare({ current, baseline: current, changes: changes({ 'src/A.cs': [1], 'src/D.cs': [1] }), touched: new Set() });
  assert.deepEqual(result.lines.filter(line => line.startsWith('::error::')),
    ['::error::Adapter code: 0.00% of the changed lines are covered, below 90%.']);
});

test('a line or branch covered on the target branch that lost coverage in an untouched file fails', () => {
  const before = figures(group({ 'src/B.cs': { 5: [1, 0, 0], 6: [1, 2, 2], 7: [1, 0, 0], 8: [0, 0, 1] } }));
  const now = { 'src/B.cs': { 5: [0, 0, 0], 6: [1, 1, 2], 8: [0, 0, 1] } };
  const failed = check({ now, before, changed: changes() });
  assert.equal(failed.passed, false);
  assert.deepEqual(failed.lines.slice(0, 4), [
    "::error::Core code: 3 lines the PR didn't touch lost coverage.",
    '::error file=src/B.cs,line=5::Covered on the target branch, and no longer covered.',
    '::error file=src/B.cs,line=6::2 branches covered on the target branch, 1 now.',
    '::error file=src/B.cs,line=7::Covered on the target branch, and no longer measured.',
  ]);
  assert.match(failed.lines.at(-1), /restore any test you deleted or weakened/);

  assert.equal(check({ now, before, changed: changes(), touched: new Set(['src/B.cs']) }).passed, true, 'a touched file is left to patch coverage');
});

test('a baseline without per-line data still checks changed lines, and warns that losses weren\'t checked', () => {
  const old = { core: fig([10, 10]), adapters: null, commit: 'b'.repeat(40) };
  const held = compare({ current: figures(group(tenCovered())), baseline: old, changes: changes({ 'src/A.cs': [1] }), touched: null });
  assert.equal(held.passed, true);
  assert.match(held.lines.join('\n'), /::warning::The target branch's coverage has no per-line data yet, so losses weren't checked/);

  const short = compare({ current: figures(group({ 'src/A.cs': { 1: [0, 0, 0] } })), baseline: old, changes: changes({ 'src/A.cs': [1] }), touched: null });
  assert.equal(short.passed, false);
});

test('a measured file whose diff GitHub left out is an error, not a pass', () => {
  assert.throws(() => check({ now: tenCovered(), changed: changes({}, ['src/A.cs']) }), /GitHub left out the diff for src\/A\.cs/);
  assert.equal(check({ now: tenCovered(), changed: changes({}, ['logo.png']) }).passed, true);
});

test('a baseline in a newer format is refused rather than read as an older one', () => {
  assert.throws(() => check({ now: tenCovered(), before: { ...figures(null), format: FORMAT + 1 }, changed: changes() }), /newer format \(3\)/);
});

test('a current-format baseline without per-line data is an error, not a skipped check', () => {
  assert.throws(() => check({ now: tenCovered(), before: figures(fig([10, 10])), changed: changes() }), /has no per-line data\. Rerun the build workflow/);
});

test('the changes come from the merge commit\'s first parent, and losses from the baseline\'s commit', async () => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const body = url.includes('/commits/') ? { parents: [{ sha: 'p1' }, { sha: 'p2' }] }
      : { status: 'ahead', files: [{ filename: 'src/A.cs', status: 'modified', patch: '@@ -1 +1,2 @@\n a\n+b' }, { filename: 'src/N.cs', previous_filename: 'src/O.cs', status: 'renamed', patch: '' }] };
    return { ok: true, status: 200, json: async () => body };
  };
  const api = { apiUrl: 'https://api.test', repository: 'o/r', token: 't', head: 'm', fetchImpl };
  const { changes: read, touched } = await readChanges({ ...api, baseline: figures(null) });
  assert.deepEqual([...read.lines.get('src/A.cs')], [2]);
  assert.deepEqual([...touched].sort(), ['src/A.cs', 'src/N.cs', 'src/O.cs']);
  assert.deepEqual(urls, ['https://api.test/repos/o/r/commits/m', 'https://api.test/repos/o/r/compare/p1...m', `https://api.test/repos/o/r/compare/${'b'.repeat(40)}...m`]);

  const behind = async url => ({ ok: true, status: 200, json: async () => (url.includes('/commits/') ? { parents: [{ sha: 'p1' }] } : { status: url.includes('p1...') ? 'ahead' : 'diverged', files: [] }) });
  await assert.rejects(readChanges({ ...api, fetchImpl: behind, baseline: figures(null) }), /diverged.*start a fresh run.*Re-running reuses the same commit/);

  urls.length = 0;
  assert.equal((await readChanges({ ...api, baseline: { core: null, adapters: null, commit: 'b' } })).touched, null);
  assert.equal(urls.length, 2, 'an old baseline needs no second comparison');
});

// A fake API serving the given runs and artifacts, recording the URLs it was asked for.
function fakeRunsApi({ runs, artifacts = [{ name: 'coverage-baseline', expired: false }] }) {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const body = url.includes('/artifacts') ? { artifacts } : { workflow_runs: runs };
    return { ok: true, status: 200, json: async () => body };
  };
  return { urls, fetchImpl };
}

const env = {
  GITHUB_API_URL: 'https://api',
  GITHUB_REPOSITORY: 'o/r',
  GITHUB_TOKEN: 't',
  GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/build.yml@refs/pull/7/merge',
};
const event = { pull_request: { base: { ref: 'main' } } };
const run = (id, eventName, repo = 'o/r') => ({ id, event: eventName, head_repository: { full_name: repo }, html_url: `run/${id}` });

test("finds the latest successful push run of this workflow on the PR's target branch", async () => {
  const api = fakeRunsApi({ runs: [run(3, 'pull_request'), run(2, 'push', 'fork/r'), run(1, 'push')] });
  assert.deepEqual(await findBaseline({ env, event, fetchImpl: api.fetchImpl }), { runId: 1, url: 'run/1' });
  assert.equal(api.urls[0], 'https://api/repos/o/r/actions/workflows/build.yml/runs?branch=main&status=success&per_page=100');
  assert.equal(api.urls[1], 'https://api/repos/o/r/actions/runs/1/artifacts?name=coverage-baseline');
});

test('a run started by hand counts, so an expired baseline can be replaced', async () => {
  const api = fakeRunsApi({ runs: [run(4, 'workflow_dispatch')] });
  assert.equal((await findBaseline({ env, event, fetchImpl: api.fetchImpl })).runId, 4);
});

test('no baseline is an error, not a pass', async () => {
  await assert.rejects(findBaseline({ env, event, fetchImpl: fakeRunsApi({ runs: [run(3, 'pull_request')] }).fetchImpl }),
    /No successful push run of build\.yml on main/);
  await assert.rejects(findBaseline({ env, event, fetchImpl: fakeRunsApi({ runs: [run(1, 'push')], artifacts: [] }).fetchImpl }),
    /has no coverage-baseline artifact, or it expired/);
  await assert.rejects(findBaseline({
    env, event, fetchImpl: fakeRunsApi({ runs: [run(1, 'push')], artifacts: [{ name: 'coverage-baseline', expired: true }] }).fetchImpl,
  }), /or it expired/);
});

const HEAD = 'e'.repeat(40);
const approval = { id: 1, user: { login: 'owner', id: 1001 }, state: 'APPROVED', commit_id: HEAD, submitted_at: '2026-10-20T09:00:00Z' };

// Runs `coverage.mjs compare` as the action does, against a local server standing in for the
// GitHub API: the merge commit, the comparisons, and the PR's issue events and reviews.
async function runCompare(t, { current, baseline, files = [], events = [], reviews = [approval], overrideUserIds = '1001', author = { id: 2002 } }) {
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.url.includes('/commits/')) return response.end(JSON.stringify({ parents: [{ sha: 'p1' }] }));
    if (request.url.includes('/compare/')) return response.end(JSON.stringify({ status: 'ahead', files }));
    const items = request.url.includes('/reviews') ? reviews : events;
    response.end(JSON.stringify(request.url.includes('page=1') ? items : []));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'compare-'));
  t.after(() => { server.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const write = (name, value) => { fs.writeFileSync(path.join(folder, name), JSON.stringify(value)); return path.join(folder, name); };

  const child = spawn(process.execPath, [new URL('../coverage.mjs', import.meta.url).pathname, 'compare',
    write('current.json', current), write('baseline.json', baseline)], {
    env: {
      ...process.env,
      GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_REPOSITORY: 'o/r',
      GITHUB_TOKEN: 't',
      GITHUB_SHA: 'merge',
      GITHUB_EVENT_PATH: write('event.json', { pull_request: { number: 7, user: author, head: { sha: HEAD, ref: 'fix-coverage', repo: { full_name: 'o/r' } } } }),
      OVERRIDE_USER_IDS: overrideUserIds,
    },
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  const status = await new Promise(resolve => child.on('close', resolve));
  return { status, output };
}

const labeled = (login, id) => ({ id: 1, event: 'labeled', actor: { login, id }, label: { name: 'coverage-override' }, created_at: '2026-10-20T10:00:00Z' });

test('a shortfall passes with the owner\'s coverage-override label, and fails without it', async t => {
  const short = {
    current: figures(group({ 'src/A.cs': { 1: [0, 0, 0] } })), baseline: figures(null),
    files: [{ filename: 'src/A.cs', status: 'added', patch: '@@ -0,0 +1 @@\n+x' }],
  };
  const approved = await runCompare(t, { ...short, events: [labeled('owner', 1001)] });
  assert.equal(approved.status, 0, approved.output);
  assert.match(approved.output, /::warning::Core code: 0\.00% of the changed lines are covered/);
  assert.match(approved.output, /Accepted, because owner applied coverage-override\./);

  const unapproved = await runCompare(t, { ...short, events: [labeled('owner', 1001)], reviews: [] });
  assert.notEqual(unapproved.status, 0);
  assert.match(unapproved.output, /doesn't approve this commit \(eeeeeee\)/);

  const own = await runCompare(t, { ...short, events: [labeled('owner', 1001)], reviews: [], author: { id: 1001 } });
  assert.equal(own.status, 0, own.output);

  const agent = await runCompare(t, { ...short, events: [labeled('factory-agent[bot]', 2002)] });
  assert.equal(agent.status, 1, agent.output);
  assert.match(agent.output, /only the repo owner's override counts/);

  assert.equal((await runCompare(t, short)).status, 1);
});

test('missing override user IDs fail the step even when coverage held', async t => {
  const result = await runCompare(t, { current: figures(group(tenCovered())), baseline: figures(null), overrideUserIds: '' });
  assert.equal(result.status, 1);
  assert.match(result.output, /OVERRIDE_USER_IDS is empty/);
});
