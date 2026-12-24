import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAILED_TESTS_NOTE, NOTHING_CHANGED_NOTE, UNCOMMITTED_NOTE, citationsNote, decide } from '../implement-plan.mjs';

const SECRET = 'oauth-token-value-for-the-test';
const NOTE = '.factory/progress.md';
const PR_BODY = '## Summary\n\nAdds lists.\n\n## Scenarios\n\n- A list is added: `AddsAList`.';

function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'implement-plan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  const commit = message => { git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  const outputs = (outcome, { pr = PR_BODY, comment = `${outcome}: lists added.` } = {}) => {
    write('.factory/run/outcome.json', JSON.stringify({ outcome }));
    write('.factory/run/pr.md', pr);
    write('.factory/run/comment.md', comment);
  };
  git('init', '-q');
  write('src/A.cs', 'class A {}\n');
  write('tests/ATests.cs', 'class ATests\n{\n    [Fact]\n    public void AddsAList() { }\n}\n');
  // As in the product: the run outputs are ignored, so committing them takes a deliberate add -f.
  write('.gitignore', '.factory/run/\n');
  const base = commit('base');
  const plan = (options = {}) => decide({ repo: dir, baseSha: base, agentOutcome: 'success', testsOutcome: 'success', secretValues: [SECRET], ...options });
  return { dir, git, write, commit, outputs, base, plan };
}

const failedWith = (result, pattern) => assert.match(result.plan.comment, pattern);

test('a done run with green tests pushes and marks the PR ready, with the agent\'s description and comment', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  const head = r.commit('add B');
  r.outputs('done');
  assert.deepEqual(r.plan().plan, {
    head, push: true, pr: { draft: false, body: PR_BODY }, comment: 'done: lists added.', outcome: 'done',
  });
});

test('a done run whose workflow test run failed becomes a draft, and the comment says why', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.outputs('done');
  const { plan } = r.plan({ testsOutcome: 'failure' });
  assert.equal(plan.pr.draft, true);
  assert.ok(plan.comment.endsWith(FAILED_TESTS_NOTE));
});

test('a done run whose Scenarios list cites a name that isn\'t a test method at the head becomes a draft, and the comment names it', t => {
  const r = repo(t);
  r.write('tests/BTests.cs', 'class BTests\n{\n    [Theory]\n    [InlineData(1)]\n    public async Task RenamesAList(int n) { }\n}\n');
  r.commit('add B');
  // Uncommitted, so the push wouldn't carry it: the plan reads the committed head.
  r.write('tests/CTests.cs', 'class CTests\n{\n    [Fact]\n    public void DeletesAList() { }\n}\n');
  r.outputs('done', { pr: '## Scenarios\n\n- Renaming: `BTests.RenamesAList` and `AddsAList`.\n  - Deleting: `DeletesAList`.\n- Ordering: the assertions in `ATests`.\n\n## Assumptions\n\nNone.' });
  const { plan, lines } = r.plan();
  assert.equal(plan.pr.draft, true);
  assert.ok(plan.comment.endsWith(citationsNote([
    '`DeletesAList` on Scenarios line 2 isn\'t a test method',
    '`ATests` on Scenarios line 3 isn\'t a test method',
  ])));
  assert.ok(lines.includes('::warning::`ATests` on Scenarios line 3 isn\'t a test method.'));
});

test('only a done run\'s Scenarios list is checked, and failed tests and bad citations both get their note', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.write(NOTE, 'Next: the rest.\n');
  r.commit('progress note');
  r.outputs('blocked', { pr: '## Scenarios\n\nNone yet.' });
  assert.equal(r.plan().plan.comment, 'blocked: lists added.');
  const s = repo(t);
  s.write('src/B.cs', 'class B {}\n');
  s.commit('add B');
  s.outputs('done', { pr: '## Summary\n\nAdds lists.' });
  const { plan } = s.plan({ testsOutcome: 'failure' });
  assert.equal(plan.comment, `done: lists added.\n\n${FAILED_TESTS_NOTE}\n\n${citationsNote(['the Scenarios list has no lines'])}`);
});

test('a done run that left uncommitted changes becomes a draft, since the test run saw files the push won\'t carry', t => {
  for (const leave of [r => r.write('src/A.cs', 'class A { int Fixed; }\n'), r => r.write('src/C.cs', 'class C {}\n')]) {
    const r = repo(t);
    r.write('src/B.cs', 'class B {}\n');
    r.commit('add B');
    r.outputs('done');
    leave(r);
    const { plan } = r.plan();
    assert.equal(plan.pr.draft, true);
    assert.ok(plan.comment.endsWith(UNCOMMITTED_NOTE));
  }
  // The run outputs are never committed, so they don't count, even where nothing ignores them.
  const r = repo(t);
  r.write('.gitignore', '');
  r.commit('stop ignoring the run outputs');
  r.outputs('done');
  assert.equal(r.plan().plan.pr.draft, false);
});

test('the uncommitted check never goes into a staged nested repo, whose clean filter would run on the host', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.outputs('done');
  const sub = path.join(r.dir, 'sub');
  const marker = path.join(path.dirname(r.dir), `${path.basename(r.dir)}-filter-ran`);
  t.after(() => fs.rmSync(marker, { force: true }));
  fs.mkdirSync(sub);
  const nested = (...args) => assert.equal(spawnSync('git', ['-C', sub, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).status, 0);
  nested('init', '-q');
  fs.writeFileSync(path.join(sub, 'f.txt'), 'f\n');
  fs.writeFileSync(path.join(sub, '.gitattributes'), 'f.txt filter=mark\n');
  nested('add', 'f.txt', '.gitattributes');
  nested('commit', '-q', '-m', 'nested');
  fs.appendFileSync(path.join(sub, '.git', 'config'), `[filter "mark"]\n\tclean = touch ${marker}; cat\n`);
  // Same size, newer time: git can only tell whether it changed by cleaning it again.
  fs.writeFileSync(path.join(sub, 'f.txt'), 'g\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(sub, 'f.txt'), later, later);
  r.git('add', 'sub');
  fs.rmSync(marker, { force: true });

  const { plan } = r.plan();
  assert.equal(fs.existsSync(marker), false, 'the nested repo\'s clean filter ran');
  assert.equal(plan.pr.draft, true, 'the staged gitlink still counts as uncommitted');
});

for (const outcome of ['blocked', 'too-big']) {
  test(`a ${outcome} run with its progress note committed pushes a draft with the agent's comment`, t => {
    const r = repo(t);
    r.write(NOTE, 'Status: blocked: awaiting answer\n');
    r.commit('progress');
    r.outputs(outcome);
    const { plan } = r.plan();
    assert.deepEqual([plan.push, plan.pr.draft, plan.comment, plan.outcome], [true, true, `${outcome}: lists added.`, outcome]);
  });
}

test('a progress note that doesn\'t match the outcome is a failure, pushed as a draft keeping the description', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.outputs('blocked');
  let result = r.plan();
  assert.deepEqual([result.plan.push, result.plan.pr, result.plan.outcome], [true, { draft: true, body: null }, null]);
  failedWith(result, /ended blocked without committing the progress note.*on the draft PR/);

  r.write(NOTE, 'Status: paused: work in progress\n');
  r.commit('progress');
  r.outputs('done');
  result = r.plan();
  failedWith(result, /ended done but left the progress note committed/);
});

test('a failed agent run pushes its commits as a draft, and with no commits pushes nothing', t => {
  const r = repo(t);
  let { plan } = r.plan({ agentOutcome: 'failure' });
  assert.deepEqual([plan.push, plan.pr], [false, null]);
  assert.match(plan.comment, /failed or reached its turn cap\. Nothing was pushed/);

  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  ({ plan } = r.plan({ agentOutcome: 'failure' }));
  assert.deepEqual([plan.push, plan.pr], [true, { draft: true, body: null }]);
});

test('a failure comment says where the run\'s transcript is, or that it wasn\'t kept', t => {
  const r = repo(t);
  let { plan } = r.plan({ agentOutcome: 'failure', transcript: { TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: 'house-todo-list/issue-4/49627243051-1-fix.jsonl.gz' } });
  assert.match(plan.comment, /check the workflow run\. The run's transcript should be kept as `house-todo-list\/issue-4\/49627243051-1-fix\.jsonl\.gz`; the job that keeps it says if it wasn't\.$/);
  ({ plan } = r.plan({ agentOutcome: 'failure', transcript: { TRANSCRIPT_KEPT: 'false', TRANSCRIPT_KEY: '' } }));
  assert.match(plan.comment, /The run's transcript wasn't kept\.$/);
});

test('a fix run done with no commits and passing tests fails, with the agent\'s comment and a note to re-run Build, not to re-apply ready', t => {
  const r = repo(t);
  r.outputs('done', { comment: 'Nothing in the code fails.' });
  const { plan } = r.plan({ runKind: 'fix' });
  assert.deepEqual(plan, {
    head: null, push: false, pr: null, comment: `Nothing in the code fails.\n\n${NOTHING_CHANGED_NOTE}`, outcome: null,
  });
  assert.doesNotMatch(plan.comment, /ready/);
  const kept = r.plan({ runKind: 'fix', transcript: { TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: 'house-todo-list/issue-35/49627243051-1-fix.jsonl.gz' } });
  assert.equal(kept.plan.comment, `Nothing in the code fails.\n\n${NOTHING_CHANGED_NOTE} The run's transcript should be kept as \`house-todo-list/issue-35/49627243051-1-fix.jsonl.gz\`; the job that keeps it says if it wasn't.`);
});

test('done with no commits still fails on an implement run, or on a fix run whose tests failed or saw uncommitted changes', t => {
  const r = repo(t);
  r.outputs('done');
  for (const options of [{}, { runKind: 'fix', testsOutcome: 'failure' }]) {
    const { plan } = r.plan(options);
    assert.deepEqual([plan.push, plan.pr, plan.outcome], [false, null, null]);
    failedWith({ plan }, /it ended done with no commits/);
  }
  r.write('src/A.cs', 'class A { int Fixed; }\n');
  const { plan } = r.plan({ runKind: 'fix' });
  assert.equal(plan.outcome, null);
  failedWith({ plan }, /it ended done with no commits/);
});

test('rewritten history and merge commits push nothing', t => {
  const r = repo(t);
  r.git('checkout', '-q', '--orphan', 'other');
  r.write('src/C.cs', 'class C {}\n');
  r.commit('unrelated');
  r.outputs('done');
  failedWith(r.plan(), /don't sit on top of the commit it started from\. Nothing was pushed/);

  r.git('checkout', '-q', '-f', r.base);
  r.git('merge', '-q', '--allow-unrelated-histories', '--no-edit', 'other');
  const result = r.plan();
  assert.equal(result.plan.push, false);
  failedWith(result, /made 1 merge commit\b/);
});

test('changing, adding or deleting a guardrail file pushes nothing, and the paths go to the log only', t => {
  const r = repo(t);
  r.write('global.json', '{}\n');
  const base = r.commit('base with a guardrail');
  r.git('rm', '-q', 'global.json');
  r.write('src/B.cs', 'class B {}\n');
  r.commit('delete it');
  r.outputs('done');
  const result = r.plan({ baseSha: base });
  assert.equal(result.plan.push, false);
  failedWith(result, /changed 1 guardrail file\./);
  assert.ok(result.lines.includes('  "global.json"'));
  assert.doesNotMatch(result.plan.comment, /global\.json/);

  const named = repo(t);
  named.write(`src/${SECRET}/global.json`, '{}\n');
  named.commit('guardrail under a secret name');
  named.outputs('done');
  assert.doesNotMatch(JSON.stringify(named.plan()), new RegExp(SECRET));
});

test('a committed symlink, or a factory file other than the progress note, pushes nothing', t => {
  let r = repo(t);
  fs.symlinkSync('/etc/passwd', path.join(r.dir, 'src/link'));
  r.commit('link');
  r.outputs('done');
  failedWith(r.plan(), /committed 1 symlink or submodule/);

  r = repo(t);
  r.write('.gitmodules', '[submodule "sub"]\n\tpath = sub\n\turl = https://example.invalid/x\n\tignore = all\n');
  r.git('add', '.gitmodules');
  r.git('update-index', '--add', '--cacheinfo', `160000,${r.base},sub`);
  r.git('commit', '-q', '-m', 'gitlink');
  r.outputs('done');
  failedWith(r.plan(), /committed 1 symlink or submodule/);

  r = repo(t);
  r.write('.factory/run/input.md', 'input\n');
  r.write(NOTE, 'Status: paused: work in progress\n');
  r.git('add', '-f', '.factory/run/input.md');
  r.commit('run files');
  r.outputs('blocked');
  failedWith(r.plan(), /committed 1 factory file other than the progress note/);

  r = repo(t);
  r.write('.Factory/notes.md', 'x\n');
  r.commit('other casing');
  r.outputs('done');
  failedWith(r.plan(), /committed 1 factory file/);
});

test('a secret value in any commit pushes nothing, even if a later commit removed it', t => {
  const r = repo(t);
  r.write('src/B.cs', `// ${SECRET}\n`);
  r.commit('add B');
  r.write('src/B.cs', 'class B {}\n');
  r.commit('tidy B');
  r.outputs('done');
  const result = r.plan();
  assert.equal(result.plan.push, false);
  failedWith(result, /commits looked like they held a secret value/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET));
});

test('a secret in a commit\'s author pushes nothing', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'add B', `--author=${SECRET} <a@b>`);
  r.outputs('done');
  failedWith(r.plan(), /commits looked like they held a secret value/);
});

test('a planted graft file can\'t hide a commit from the checks', t => {
  const r = repo(t);
  r.write('src/B.cs', `// ${SECRET}\n`);
  r.commit('add the secret');
  r.write('src/B.cs', 'class B {}\n');
  const head = r.commit('remove it');
  fs.writeFileSync(path.join(r.dir, '.git/info/grafts'), `${head} ${r.base}\n`);
  assert.equal(r.git('rev-list', '--count', `${r.base}..HEAD`), '1', 'git honours the graft by default');
  r.outputs('done');
  failedWith(r.plan(), /commits looked like they held a secret value/);
});

test('a secret in the PR description or comment posts only the failure comment, never the text', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.outputs('done', { comment: `done: the token is ${SECRET}` });
  const result = r.plan();
  assert.deepEqual(result.plan.pr, { draft: true, body: null });
  failedWith(result, /description or comment looked like it held a secret value/);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET));
});

test('the agent\'s files are refused when symlinked, missing, extra or malformed', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  const problem = () => r.plan().plan.comment;

  r.outputs('done');
  fs.rmSync(path.join(r.dir, '.factory/run/comment.md'));
  fs.symlinkSync(path.join(r.dir, 'src/B.cs'), path.join(r.dir, '.factory/run/comment.md'));
  assert.match(problem(), /comment\.md isn't a plain file/);

  fs.renameSync(path.join(r.dir, '.factory/run'), path.join(r.dir, 'elsewhere'));
  fs.symlinkSync(path.join(r.dir, 'elsewhere'), path.join(r.dir, '.factory/run'));
  assert.match(problem(), /\.factory\/run isn't a folder/);
  fs.rmSync(path.join(r.dir, '.factory/run'));

  r.outputs('done');
  r.write('.factory/run/notes.md', 'x\n');
  assert.match(problem(), /wrote 1 file in \.factory\/run it shouldn't have/);
  fs.rmSync(path.join(r.dir, '.factory/run/notes.md'));

  fs.rmSync(path.join(r.dir, '.factory/run/pr.md'));
  assert.equal(spawnSync('mkfifo', [path.join(r.dir, '.factory/run/pr.md')]).status, 0);
  assert.match(problem(), /pr\.md isn't a plain file/, 'a FIFO is refused without hanging');
  fs.rmSync(path.join(r.dir, '.factory/run/pr.md'));
  r.outputs('done', { pr: 'x'.repeat(300 * 1024) });
  assert.match(problem(), /pr\.md isn't a plain file under 256 KiB/);
  r.outputs('done');

  r.write('.factory/run/outcome.json', '{ "outcome": "finished" }');
  assert.match(problem(), /outcome isn't one of done, blocked, too-big/);
  r.outputs('done', { pr: '   ' });
  assert.match(problem(), /PR description is empty/);
  r.outputs('done', { comment: 'Done.\n\n<!--  Factory-Run kind=fix outcome=done head=none -->' });
  assert.match(problem(), /comment holds a factory marker/);
  fs.rmSync(path.join(r.dir, '.factory/run/pr.md'));
  assert.match(problem(), /didn't write pr\.md/);
});

test('the script writes the plan with the issue number once, and fails closed without a full base SHA', t => {
  const r = repo(t);
  r.write('src/B.cs', 'class B {}\n');
  r.commit('add B');
  r.outputs('done');
  const script = fileURLToPath(new URL('../implement-plan.mjs', import.meta.url));
  const planFile = path.join(r.dir, '..', `${path.basename(r.dir)}.plan.json`);
  t.after(() => fs.rmSync(planFile, { force: true }));
  const run = (base, kind = 'implement') => spawnSync(process.execPath, [script, planFile], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, FACTORY_REPO: r.dir, FACTORY_BASE_SHA: base, FACTORY_ISSUE: '35', FACTORY_RUN_KIND: kind, AGENT_OUTCOME: 'success', TESTS_OUTCOME: 'success', SECRET_VALUES: SECRET },
  });
  const ok = run(r.base);
  assert.equal(ok.status, 0, ok.stdout);
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  assert.deepEqual([plan.issue, plan.push, plan.pr.draft], [35, true, false]);
  assert.equal(run(r.base).status, 1, 'a plan file already there is refused, not replaced');
  fs.rmSync(planFile);
  assert.equal(run('HEAD').status, 1);
  for (const kind of ['', 'repair']) {
    const refused = run(r.base, kind);
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /FACTORY_RUN_KIND must be one of implement, fix/);
    assert.equal(fs.existsSync(planFile), false);
  }
});
