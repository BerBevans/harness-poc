import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEPENDS_ON_MISSING, FACTORY_IDENTITY, dependsOnLine, prepare, slugFor, stoppedPlan } from '../branch-prep.mjs';
import { pushBranch, readPlan } from '../implement-post.mjs';
import { composeBody } from '../lib/spec-body.mjs';

const SPEC = '## Summary\n\nMembers are seeded.\n\n## Acceptance criteria\n\n- Given a member, when the app starts, then they exist.\n';
const REQUEST = '## Outcome\n\nMembers.\n\n## Order and dependencies\n\n- Order: foundation 2 of 3\n- Depends on: #35\n- Blocks: #4\n\n## Notes for spec refinement\n\n- Depends on: #99 (not the dependency line)\n';
const issue = (overrides = {}) => ({ number: 36, title: 'Members of the house, seeded from configuration', body: composeBody(SPEC, REQUEST), ...overrides });

function gitIn(dir, ...args) {
  const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

// A remote with main, a seeding clone to change it, and `checkout()`: a fresh full clone, as
// actions/checkout leaves it with fetch-depth: 0.
function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-prep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const seed = path.join(root, 'seed');
  gitIn(root, 'init', '-q', '--bare', '-b', 'main', remote);
  gitIn(root, 'clone', '-q', remote, seed);
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(seed, name)), { recursive: true }); fs.writeFileSync(path.join(seed, name), text); };
  const commit = (message, ref = 'main') => { gitIn(seed, 'add', '-A'); gitIn(seed, 'commit', '-q', '-m', message); gitIn(seed, 'push', '-q', 'origin', `HEAD:refs/heads/${ref}`); return gitIn(seed, 'rev-parse', 'HEAD'); };
  write('src/A.cs', 'class A {}\n');
  write('.gitignore', '.factory/run/\n');
  const base = commit('base');
  let clones = 0;
  const checkout = () => {
    const dir = path.join(root, `checkout-${clones++}`);
    gitIn(root, 'clone', '-q', '--no-local', remote, dir);
    return dir;
  };
  return { root, remote, seed, write, commit, base, checkout };
}

const input = repo => fs.readFileSync(path.join(repo, '.factory/run/input.md'), 'utf8');
const parents = (repo, ref) => gitIn(repo, 'rev-list', '--parents', '-n', '1', ref).split(' ').slice(1);

test('a first run branches from main, commits the spec copy on top and writes the input', t => {
  const s = setup(t);
  const repo = s.checkout();
  const result = prepare({ repo, issue: issue() });

  assert.equal(result.resumed, false);
  assert.equal(result.mainSha, s.base);
  assert.equal(result.specPath, 'docs/specs/36-members-of-the-house-seeded-from-configuration.md');
  assert.equal(gitIn(repo, 'symbolic-ref', '--short', 'HEAD'), 'factory/issue-36');
  assert.equal(result.baseSha, gitIn(repo, 'rev-parse', 'HEAD'));
  assert.deepEqual(parents(repo, 'HEAD'), [s.base]);
  assert.equal(gitIn(repo, 'show', `HEAD:${result.specPath}`) + '\n', SPEC);
  assert.equal(gitIn(repo, 'log', '-1', '--format=%an <%ae> %cn <%ce>'),
    `${FACTORY_IDENTITY.name} <${FACTORY_IDENTITY.email}> ${FACTORY_IDENTITY.name} <${FACTORY_IDENTITY.email}>`);
  assert.equal(input(repo), [
    '# Implementer run',
    '',
    '- Issue: #36, "Members of the house, seeded from configuration"',
    `- Spec: \`${result.specPath}\``,
    '- Run: the first run: `factory/issue-36` starts from main',
    '- Depends on: #35',
    '- Size: no approval above the usual stop at 380 lines',
    '',
  ].join('\n'));
  assert.equal(gitIn(repo, 'status', '--porcelain'), '', 'input.md is ignored and nothing else is left over');
});

test('the owner\'s size approval moves the stop up to the limit in the input', t => {
  const repo = setup(t).checkout();
  prepare({ repo, issue: issue(), sizeApproved: true });
  assert.match(input(repo), /^- Size: the owner approved up to 400 lines, so stop only above 400, not at 380$/m);
});

test('a resumed run merges main into the branch and rewrites the spec copy where it already is', t => {
  const s = setup(t);
  gitIn(s.seed, 'checkout', '-q', '-b', 'factory/issue-36');
  s.write('docs/specs/36-members.md', '## Summary\n\nThe old spec.\n');
  s.write('src/B.cs', 'class B {}\n');
  const agentWork = s.commit('agent work', 'factory/issue-36');
  gitIn(s.seed, 'checkout', '-q', 'main');
  s.write('src/C.cs', 'class C {}\n');
  const main = s.commit('main moved on');

  const repo = s.checkout();
  const result = prepare({ repo, issue: issue() });

  assert.equal(result.resumed, true);
  assert.equal(result.specPath, 'docs/specs/36-members.md', 'the copy stays where the branch has it, whatever the title says');
  const merge = gitIn(repo, 'rev-parse', 'HEAD~1');
  assert.deepEqual(parents(repo, merge), [agentWork, main], 'main was merged in as a merge commit, nothing rewritten');
  assert.equal(gitIn(repo, 'log', '-1', '--format=%s %an <%ae>', merge), `Merge main into factory/issue-36 ${FACTORY_IDENTITY.name} <${FACTORY_IDENTITY.email}>`);
  assert.equal(gitIn(repo, 'show', `HEAD:${result.specPath}`) + '\n', SPEC);
  assert.equal(result.baseSha, gitIn(repo, 'rev-parse', 'HEAD'));
  assert.match(input(repo), /^- Run: resumes an earlier run: `factory\/issue-36` already existed, and the workflow merged main into it$/m);
});

test('a resumed run whose spec copy already matches commits nothing beyond the merge', t => {
  const s = setup(t);
  gitIn(s.seed, 'checkout', '-q', '-b', 'factory/issue-36');
  s.write('docs/specs/36-members.md', SPEC);
  const agentWork = s.commit('agent work', 'factory/issue-36');

  const repo = s.checkout();
  const result = prepare({ repo, issue: issue() });
  assert.equal(result.baseSha, agentWork, 'main had nothing new, so there was nothing to merge or commit');
});

test('the branch\'s own attributes and ignore rules don\'t change the spec copy or stop the run', t => {
  for (const [name, setupBranch] of [
    ['CRLF line endings, copy unchanged', s => { s.write('.gitattributes', '* text=auto eol=crlf\n'); s.write('docs/specs/36-members.md', SPEC); }],
    ['CRLF line endings, copy changed', s => { s.write('.gitattributes', '* text=auto eol=crlf\n'); s.write('docs/specs/36-members.md', 'Old.\n'); }],
    ['an ignored specs folder', s => { s.write('docs/specs/36-members.md', 'Old.\n'); s.write('.gitignore', '.factory/run/\ndocs/specs/\n'); }],
  ]) {
    const s = setup(t);
    gitIn(s.seed, 'checkout', '-q', '-b', 'factory/issue-36');
    setupBranch(s);
    gitIn(s.seed, 'add', '-f', '-A');
    s.commit('agent work', 'factory/issue-36');
    const repo = s.checkout();
    const result = prepare({ repo, issue: issue() });
    assert.equal(result.specPath, 'docs/specs/36-members.md', name);
    assert.equal(gitIn(repo, 'cat-file', 'blob', `${result.baseSha}:${result.specPath}`) + '\n', SPEC, name);
    assert.equal(gitIn(repo, 'status', '--porcelain'), '', name);
  }
});

test('a branch main has already caught up with still gets a merge commit', t => {
  const s = setup(t);
  gitIn(s.seed, 'push', '-q', 'origin', 'HEAD:refs/heads/factory/issue-36');
  s.write('src/C.cs', 'class C {}\n');
  const main = s.commit('main moved on');
  const repo = s.checkout();
  prepare({ repo, issue: issue() });
  assert.deepEqual(parents(repo, 'HEAD~1'), [s.base, main]);
});

test('a conflict with main stops the run with the branch left clean, and its plan is one implement-post accepts', t => {
  const s = setup(t);
  gitIn(s.seed, 'checkout', '-q', '-b', 'factory/issue-36');
  s.write('src/A.cs', 'class A { int Branch; }\n');
  s.commit('agent work', 'factory/issue-36');
  gitIn(s.seed, 'checkout', '-q', 'main');
  s.write('src/A.cs', 'class A { int Main; }\n');
  s.commit('main moved on');

  const repo = s.checkout();
  const result = prepare({ repo, issue: issue() });
  assert.match(result.problem, /^merging main into `factory\/issue-36` conflicted/);
  assert.equal(gitIn(repo, 'status', '--porcelain'), '');
  assert.equal(fs.existsSync(path.join(repo, '.git/MERGE_HEAD')), false);

  const planFile = path.join(s.root, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(stoppedPlan(36, result.problem)));
  const plan = readPlan(planFile, 36);
  assert.equal(plan.push, false);
  assert.match(plan.comment, /^The implementer's run didn't finish: merging main .*Nothing was pushed\./);
});

test('an issue with no spec, or a branch with two spec copies, stops the run', t => {
  const s = setup(t);
  assert.deepEqual(prepare({ repo: s.checkout(), issue: issue({ body: 'Just a request.' }) }),
    { problem: 'the issue has no spec above its original request' });

  gitIn(s.seed, 'checkout', '-q', '-b', 'factory/issue-36');
  s.write('docs/specs/36-members.md', SPEC);
  s.write('docs/specs/36-other.md', SPEC);
  s.write('docs/specs/360-not-this-issue.md', SPEC);
  s.commit('two copies', 'factory/issue-36');
  assert.match(prepare({ repo: s.checkout(), issue: issue() }).problem, /^the branch holds 2 spec copies for #36/);
});

test('the workflow won\'t write the spec copy or the input through a committed symlink', t => {
  const s = setup(t);
  gitIn(s.seed, 'checkout', '-q', '-b', 'factory/issue-36');
  fs.mkdirSync(path.join(s.seed, 'docs'));
  fs.mkdirSync(path.join(s.root, 'outside'));
  fs.symlinkSync(path.join(s.root, 'outside'), path.join(s.seed, 'docs/specs'));
  s.commit('a symlinked specs folder', 'factory/issue-36');
  assert.throws(() => prepare({ repo: s.checkout(), issue: issue() }), /docs\/specs isn't a plain folder/);
  assert.deepEqual(fs.readdirSync(path.join(s.root, 'outside')), []);

  const t2 = setup(t);
  gitIn(t2.seed, 'checkout', '-q', '-b', 'factory/issue-36');
  fs.mkdirSync(path.join(t2.root, 'elsewhere'));
  fs.symlinkSync(path.join(t2.root, 'elsewhere'), path.join(t2.seed, '.factory'));
  t2.commit('a symlinked factory folder', 'factory/issue-36');
  assert.throws(() => prepare({ repo: t2.checkout(), issue: issue() }), /\.factory isn't a plain folder/);
  assert.deepEqual(fs.readdirSync(path.join(t2.root, 'elsewhere')), []);
});

test('a shallow checkout is refused by the preparation and by the push', t => {
  const s = setup(t);
  const shallow = path.join(s.root, 'shallow');
  gitIn(s.root, 'clone', '-q', '--depth', '1', `file://${s.remote}`, shallow);
  assert.throws(() => prepare({ repo: shallow, issue: issue() }), /The checkout is shallow/);
  assert.throws(() => pushBranch({ repo: shallow, head: s.base, branch: 'factory/issue-36', url: s.remote, token: 'app-token' }), /The checkout is shallow/);
});

test('the Depends on line comes only from the original request\'s Order and dependencies section', () => {
  assert.equal(dependsOnLine(composeBody(SPEC, REQUEST)), '#35');
  const other = REQUEST.split('- Depends on: #35\n').join('- Depends on: #4, which builds the test key.\n');
  assert.equal(dependsOnLine(composeBody(SPEC, other)), '#4, which builds the test key.');
  assert.equal(dependsOnLine(composeBody(SPEC, REQUEST.split('- Depends on: #35\n').join(''))), null, 'a line elsewhere doesn\'t count');
  assert.equal(dependsOnLine(composeBody('## Order and dependencies\n\n- Depends on: #1\n', '## Outcome\n\nNo section.\n')), null, 'the spec above doesn\'t count');
  assert.equal(dependsOnLine(composeBody(SPEC, '## Order and dependencies\n\n- Depends on:   \n')), null, 'an empty value is missing');
  assert.equal(dependsOnLine(composeBody(SPEC, '## Order and dependencies\r\n\r\n* Depends on: none\r\n')), 'none');
  assert.equal(dependsOnLine('No markers at all.'), null);
});

test('a missing Depends on line is said in the input, never left empty', t => {
  const s = setup(t);
  const repo = s.checkout();
  prepare({ repo, issue: issue({ body: composeBody(SPEC, '## Outcome\n\nMembers.\n') }) });
  assert.match(input(repo), new RegExp(`^- Depends on: ${DEPENDS_ON_MISSING}$`, 'm'));
});

test('the slug is lower case letters, digits and single hyphens, cut at 50 characters', () => {
  assert.equal(slugFor('Storage and the house: first migration'), 'storage-and-the-house-first-migration');
  assert.equal(slugFor('Café  --  CRUD (v2)!'), 'cafe-crud-v2');
  assert.equal(slugFor('a'.repeat(49) + ' bc'), 'a'.repeat(49));
  assert.equal(slugFor('日本語'), 'spec');
});
