import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUNDLE, WITHHELD, giveBranch, giveWork, takeBranch, takeWork } from '../implement-handover.mjs';

const SECRET = 'oauth-token-value-for-the-test';
const SCRIPT = fileURLToPath(new URL('../implement-handover.mjs', import.meta.url));

function git(dir, ...args) {
  const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** A run taken as far as the agent's job: `agent` is its checkout, made from what prepare handed over. */
function run(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-handover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = name => path.join(root, name);
  const put = (dir, name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  const commit = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); return git(dir, 'rev-parse', 'HEAD'); };
  fs.mkdirSync(at('prepare'));
  git(at('prepare'), 'init', '-q');
  put(at('prepare'), '.gitignore', '.factory/run/\n');
  put(at('prepare'), 'tests/ATests.cs', 'class ATests\n{\n    [Fact]\n    public void AddsAList() { }\n}\n');
  put(at('prepare'), 'Directory.Build.props', '<Project />\n');
  const base = commit(at('prepare'), 'base');
  put(at('prepare'), '.factory/run/input.md', 'the input\n');
  giveBranch({ repo: at('prepare'), folder: at('branch') });
  takeBranch({ repo: at('agent'), folder: at('branch'), baseSha: base, issue: 7 });
  const agent = at('agent');
  const outputs = (pr = '## Scenarios\n\n- A list is added: `AddsAList`.') => {
    put(agent, '.factory/run/outcome.json', '{"outcome":"done"}');
    put(agent, '.factory/run/pr.md', pr);
    put(agent, '.factory/run/comment.md', 'Lists added.');
  };
  const give = (options = {}) => giveWork({ repo: agent, folder: at('work'), baseSha: base, agentOutcome: 'success', secretValues: [SECRET], ...options });
  const take = (options = {}) => takeWork({
    repo: at('post'), folder: at('work'), baseSha: base, runKind: 'implement', agentOutcome: 'success', testsOutcome: 'success',
    withheld: 'none', uncommitted: 'false', ...options,
  });
  return { at, agent, base, put: (name, text) => put(agent, name, text), commit: message => commit(agent, message), outputs, give, take, handedOver: () => fs.readdirSync(at('work')).sort() };
}

test('the agent\'s job gets the prepared branch, its files and the input, and no remote', t => {
  const r = run(t);
  assert.equal(git(r.agent, 'rev-parse', 'HEAD'), r.base);
  assert.equal(git(r.agent, 'branch', '--show-current'), 'factory/issue-7');
  assert.equal(git(r.agent, 'status', '--porcelain'), '');
  assert.equal(git(r.agent, 'for-each-ref', '--format=%(refname)'), 'refs/heads/factory/issue-7');
  assert.equal(git(r.agent, 'remote'), '');
  assert.equal(fs.readFileSync(path.join(r.agent, '.factory/run/input.md'), 'utf8'), 'the input\n');
});

test('a branch at another commit than the one prepare reported is refused', t => {
  const r = run(t);
  assert.throws(() => takeBranch({ repo: r.at('other'), folder: r.at('branch'), baseSha: 'a'.repeat(40), issue: 7 }), /not the starting commit/);
});

test('a folder already in use is refused, since a repo there would bring its own settings', t => {
  const r = run(t);
  assert.throws(() => r.take({ repo: r.agent, folder: r.at('branch') }), /isn't empty/);
});

test('a bundle with a malformed object is refused', t => {
  const r = run(t);
  const blob = git(r.agent, 'rev-parse', 'HEAD:.gitignore');
  const tree = spawnSync('git', ['-C', r.agent, 'mktree'], { encoding: 'utf8', input: `120000 blob ${blob}\t.gitmodules\n` }).stdout.trim();
  git(r.agent, 'update-ref', 'HEAD', git(r.agent, 'commit-tree', '-p', 'HEAD', '-m', 'odd', tree));
  git(r.agent, 'bundle', 'create', '--quiet', path.join(r.at('branch'), BUNDLE), 'HEAD');
  assert.throws(() => r.take({ folder: r.at('branch') }), /gitmodulesSymlink/);
});

test('finished work is planned from the commits, which are never written to disk', t => {
  const r = run(t);
  r.put('src/B.cs', 'class B {}\n');
  const head = r.commit('add B');
  r.outputs();
  assert.deepEqual(r.give(), { withheld: 'none', dirty: false, lines: ['Handed the work over.'] });
  const { plan } = r.take();
  assert.deepEqual(plan, { head, push: true, pr: { draft: false, body: '## Scenarios\n\n- A list is added: `AddsAList`.' }, comment: 'Lists added.', outcome: 'done' });
  assert.deepEqual(fs.readdirSync(r.at('post')).sort(), ['.factory', '.git']);
});

test('a planted plan is ignored, and a guardrail change is refused although the agent\'s job says all is well', t => {
  const r = run(t);
  r.put('Directory.Build.props', '<Project><PropertyGroup /></Project>\n');
  const head = r.commit('loosen the build');
  r.outputs();
  r.give();
  fs.writeFileSync(path.join(r.at('work'), 'plan.json'), JSON.stringify({ issue: 7, head, push: true, pr: { draft: false, body: 'x' }, comment: 'x', outcome: 'done' }));
  const { plan } = r.take();
  assert.equal(plan.push, false);
  assert.match(plan.comment, /it changed 1 guardrail file/);
});

test('commits that don\'t sit on the starting commit are refused', t => {
  const r = run(t);
  git(r.agent, 'checkout', '-q', '--orphan', 'other');
  r.commit('a new history');
  r.outputs();
  r.give();
  const { plan } = r.take();
  assert.equal(plan.push, false);
  assert.match(plan.comment, /don't sit on top of the commit it started from/);
});

const secretPlaces = {
  'a commit that a later one tidies up': r => {
    r.put('src/B.cs', `// ${SECRET}\n`);
    r.commit('add B');
    r.put('src/B.cs', 'class B {}\n');
    r.commit('tidy B');
    r.outputs();
  },
  'a merge\'s own changes': r => {
    git(r.agent, 'checkout', '-q', '-b', 'side');
    r.put('src/B.cs', 'class B {}\n');
    r.commit('add B');
    git(r.agent, 'checkout', '-q', '-');
    git(r.agent, 'merge', '-q', '--no-ff', '--no-commit', 'side');
    r.put('src/C.cs', `// ${SECRET}\n`);
    r.commit('merge');
    r.outputs();
  },
  'the PR description': r => {
    r.put('src/B.cs', 'class B {}\n');
    r.commit('add B');
    r.outputs(`The token is ${SECRET}.`);
  },
};
for (const [place, plant] of Object.entries(secretPlaces)) {
  test(`a secret in ${place} keeps everything back`, t => {
    const r = run(t);
    plant(r);
    assert.equal(r.give().withheld, 'secret');
    assert.deepEqual(r.handedOver(), []);
    const { plan } = r.take({ withheld: 'secret' });
    assert.equal(plan.push, false);
    assert.ok(plan.comment.includes(WITHHELD.secret));
  });
}

test('a token handed over all the same is refused by its shape', t => {
  const r = run(t);
  r.put('src/B.cs', `// AKIA${'A'.repeat(16)}\n`);
  r.commit('add B');
  r.outputs();
  git(r.agent, 'bundle', 'create', '--quiet', path.join(r.at('branch'), BUNDLE), 'HEAD');
  const { plan } = r.take({ folder: r.at('branch') });
  assert.equal(plan.push, false);
  assert.match(plan.comment, /commits looked like they held an AWS access key/);
});

test('a repo in the bundle\'s place, or a file pointing at one, is refused before git reads it', t => {
  const r = run(t);
  const bundle = path.join(r.at('branch'), BUNDLE);
  fs.rmSync(bundle);
  fs.cpSync(r.agent, bundle, { recursive: true });
  assert.throws(() => r.take({ folder: r.at('branch') }), /isn't a plain file/);
  fs.rmSync(bundle, { recursive: true });
  fs.writeFileSync(bundle, `gitdir: ${r.agent}/.git\n`);
  assert.throws(() => r.take({ folder: r.at('branch') }), /isn't a git bundle/);
});

test('unusable output files are kept back, but not the commits', t => {
  const r = run(t);
  r.put('src/B.cs', 'class B {}\n');
  const head = r.commit('add B');
  r.outputs();
  fs.rmSync(path.join(r.agent, '.factory/run/pr.md'));
  assert.equal(r.give().withheld, 'unusable');
  assert.deepEqual(r.handedOver(), [BUNDLE]);
  const { plan } = r.take({ withheld: 'unusable' });
  assert.deepEqual([plan.push, plan.head, plan.pr], [true, head, { draft: true, body: null }]);
  assert.ok(plan.comment.includes(WITHHELD.unusable));
});

test('a run that hit its turn cap still hands its commits over, for a draft', t => {
  const r = run(t);
  r.put('src/B.cs', 'class B {}\n');
  r.commit('add B');
  assert.equal(r.give({ agentOutcome: 'failure' }).withheld, 'none');
  assert.deepEqual(r.handedOver(), [BUNDLE]);
  const { plan } = r.take({ agentOutcome: 'failure' });
  assert.deepEqual([plan.push, plan.pr.draft, plan.outcome], [true, true, null]);
});

test('failed tests, uncommitted changes, or no word on them make a draft', t => {
  const r = run(t);
  r.put('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.outputs();
  r.put('src/C.cs', 'class C {}\n');
  assert.equal(r.give().dirty, true);
  for (const [name, options] of [['a', { testsOutcome: 'failure' }], ['b', { uncommitted: 'true' }], ['c', { uncommitted: '' }]]) {
    assert.equal(r.take({ repo: r.at(name), ...options }).plan.pr.draft, true, name);
  }
});

test('a job that died before handing over gets a failure comment and no push', t => {
  const r = run(t);
  for (const withheld of [undefined, '']) {
    const { plan } = r.take({ folder: r.at('missing'), agentOutcome: '', testsOutcome: '', withheld, uncommitted: '' });
    assert.deepEqual([plan.push, plan.pr, plan.outcome], [false, null, null]);
    assert.ok(plan.comment.includes(WITHHELD.lost));
  }
});

test('an output file handed over as a symlink is refused, and so is an unknown reason', t => {
  const r = run(t);
  r.put('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.outputs();
  r.give();
  fs.rmSync(path.join(r.at('work'), 'pr.md'));
  fs.symlinkSync('/etc/hostname', path.join(r.at('work'), 'pr.md'));
  const { plan } = r.take();
  assert.match(plan.comment, /pr\.md wasn't handed over as a plain file/);
  assert.throws(() => r.take({ repo: r.at('again'), withheld: 'constructor' }), /unknown reason/);
});

test('the commands pass their results on through step outputs and the plan file', t => {
  const r = run(t);
  r.put('src/B.cs', 'class B {}\n');
  const head = r.commit('add B');
  r.outputs();
  const output = r.at('output');
  const call = (args, env) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, FACTORY_BASE_SHA: r.base, GITHUB_OUTPUT: output, ...env } });
  const gave = call(['give-work', r.at('work')], { FACTORY_REPO: r.agent, AGENT_OUTCOME: 'success', SECRET_VALUES: SECRET });
  assert.equal(gave.status, 0, gave.stdout);
  assert.equal(fs.readFileSync(output, 'utf8'), 'withheld=none\nuncommitted=false\n');
  const took = call(['take-work', r.at('work'), r.at('plan.json')], {
    FACTORY_REPO: r.at('post'), FACTORY_ISSUE: '7', FACTORY_RUN_KIND: 'implement', AGENT_OUTCOME: 'success', TESTS_OUTCOME: 'success', WITHHELD: 'none', UNCOMMITTED: 'false',
  });
  assert.equal(took.status, 0, took.stdout);
  const plan = JSON.parse(fs.readFileSync(r.at('plan.json'), 'utf8'));
  assert.deepEqual([plan.issue, plan.head, plan.push], [7, head, true]);
  // A branch name could move, and with it the range that's scanned.
  const refused = call(['give-work', r.at('work2')], { FACTORY_REPO: r.agent, AGENT_OUTCOME: 'success', SECRET_VALUES: SECRET, FACTORY_BASE_SHA: 'HEAD' });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /FACTORY_BASE_SHA must be a full commit SHA/);
});
