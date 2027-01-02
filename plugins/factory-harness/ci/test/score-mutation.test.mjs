import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readProjectResults, scoreProjects, writeProjectResult } from '../score-mutation.mjs';

const root = path.resolve('/r');
const script = fileURLToPath(new URL('../score-mutation.mjs', import.meta.url));
const mutants = (killed, survived) => [...Array(killed).fill('Killed'), ...Array(survived).fill('Survived')]
  .map(status => ({ status, mutatorName: 'Equality mutation', location: { start: { line: 4 } } }));
const report = (project, killed, survived) => ({ projectRoot: path.join(root, 'src', project), files: { [path.join(root, 'src', project, 'A.cs')]: { mutants: mutants(killed, survived) } } });
const both = ['App.Core', 'App.Web'];
const core = { project: 'App.Core', chosen: both, report: report('App.Core', 9, 1) };
const web = { project: 'App.Web', chosen: both, report: report('App.Web', 7, 3) };

const tempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-score-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('the projects are scored together, so one below the threshold can pass with the other', () => {
  const { result } = scoreProjects([core, web], root);
  assert.equal(result.passed, true);
  assert.match(result.lines[0], /80\.00% \(16 of 20/);
});

test('a low score together fails, can be overridden, and names the file each mutant is in', () => {
  const { result, overridable } = scoreProjects([core, { ...web, report: report('App.Web', 1, 9) }], root);
  assert.deepEqual([result.passed, overridable], [false, true]);
  assert.match(result.lines.join('\n'), /file=src\/App\.Web\/A\.cs,line=4/);
});

test('a chosen project without exactly one report is an error', () => {
  assert.throws(() => scoreProjects([core], root), /mutating App\.Web, which needs exactly one report/);
  assert.throws(() => scoreProjects([core, { ...web, report: null }], root), /App\.Web/);
  assert.throws(() => scoreProjects([core, web, web], root), /App\.Web/);
});

test('a report for a project nobody chose does not count towards the score', () => {
  const extra = { project: 'App.Extra', chosen: both, report: report('App.Extra', 100, 0) };
  assert.match(scoreProjects([core, web, extra], root).result.lines[0], /\(16 of 20/);
});

test('no results, or jobs that chose different projects, are an error', () => {
  assert.throws(() => scoreProjects([], root), /No project left/);
  assert.throws(() => scoreProjects([core, { ...web, chosen: ['App.Web'] }], root), /chose different projects/);
});

test('a PR that calls for mutating nothing passes, with nothing to override', () => {
  const none = both.map(project => ({ project, chosen: [], report: null }));
  const { result, overridable } = scoreProjects(none, root);
  assert.deepEqual([result.passed, overridable], [true, false]);
});

test('results are read back as they were written, and a folder without one is an error', t => {
  const dir = tempDir(t);
  writeProjectResult(path.join(dir, 'mutation-result-App.Core'), core);
  writeProjectResult(path.join(dir, 'mutation-result-App.Web'), { ...web, report: null });
  assert.deepEqual(readProjectResults(dir), [core, { ...web, report: null }]);
  assert.deepEqual(readProjectResults(path.join(dir, 'missing')), []);
  fs.mkdirSync(path.join(dir, 'empty'));
  assert.throws(() => readProjectResults(dir));
});

test('a single result is also read when the download put it straight in the folder', t => {
  const dir = path.join(tempDir(t), 'results');
  writeProjectResult(dir, core);
  assert.deepEqual(readProjectResults(dir), [core]);
});

test('the actions pass the scripts what they read, and the download finds what the upload names', () => {
  const read = relative => fs.readFileSync(new URL(`../../../../actions/${relative}/action.yml`, import.meta.url), 'utf8');
  const [mutate, score] = [read('mutation-test'), read('mutation-score')];
  const prefix = mutate.match(/name: (\S+-)\$\{\{ inputs\.project \}\}/)[1];
  assert.ok(score.includes(`pattern: ${prefix}*`));
  assert.match(mutate, /MUTATE_PROJECT: \$\{\{ inputs\.project \}\}/);
  assert.match(mutate, /"\$RUNNER_TEMP\/mutation"\n/);
  assert.match(mutate, /path: \$\{\{ runner\.temp \}\}\/mutation\/result\n/);
  for (const [name, input] of [['JOBS_RESULT', 'jobs-result'], ['OVERRIDE_USER_IDS', 'override-user-ids'], ['GITHUB_TOKEN', 'github-token']]) {
    assert.ok(score.includes(`${name}: \${{ inputs.${input} }}`), name);
  }
  assert.ok(score.includes('path: ${{ runner.temp }}/mutation-results') && score.includes('"$RUNNER_TEMP/mutation-results"'));
});

test('run as a script, it passes good results only when every job succeeded', t => {
  const dir = tempDir(t);
  writeProjectResult(path.join(dir, 'a'), core);
  writeProjectResult(path.join(dir, 'b'), web);
  const run = (jobs, event = 'pull_request') => spawnSync(process.execPath, [script, dir], {
    encoding: 'utf8', env: { GITHUB_EVENT_NAME: event, JOBS_RESULT: jobs, OVERRIDE_USER_IDS: '1', GITHUB_WORKSPACE: root },
  });
  assert.equal(run('success').status, 0);
  for (const jobs of ['failure', 'cancelled', 'skipped', '']) {
    const { status, stdout } = run(jobs);
    assert.equal(status, 1);
    assert.ok(stdout.includes(`ended "${jobs}", not "success"`));
  }
  assert.equal(run('success', 'push').status, 1);
});
