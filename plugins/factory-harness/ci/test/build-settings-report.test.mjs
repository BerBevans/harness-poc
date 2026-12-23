import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { committedProjects, evaluate, listProjects, readRecords, solutionProjects } from '../build-settings-report.mjs';

const projects = [path.resolve('/repo/src/App/App.csproj'), path.resolve('/repo/tests/App.UnitTests/App.UnitTests.csproj')];

test('passes when every project is recorded', () => {
  assert.deepEqual(evaluate({ projects, recorded: projects, committed: projects }), { passed: true, lines: ['Build settings checked for all 2 projects.'] });
});

test('fails naming each project with no record', () => {
  const result = evaluate({ projects, recorded: [projects[0]], committed: projects });
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /App\.UnitTests\.csproj::No build-settings record\./);
  assert.match(result.lines.at(-1), /Don't change how the build imports files/);
});

test('matches paths whatever their case', () => {
  assert.equal(evaluate({ projects, recorded: projects.map(p => p.toUpperCase()), committed: projects.map(p => p.toLowerCase()) }).passed, true);
});

test('fails naming each committed project that is not in the solution', () => {
  const result = evaluate({ projects: [projects[0]], recorded: [projects[0]], committed: projects });
  assert.equal(result.passed, false);
  assert.equal(result.lines.length, 2);
  assert.match(result.lines[0], /App\.UnitTests\.csproj::This project isn't in the solution\./);
  assert.match(result.lines[1], /its tests don't run/);
});

test('finds the committed projects at or below the solution, whatever their case, and no others', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'committed-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  for (const file of ['all/App.slnx', 'all/App/App.csproj', 'all/tests/Ünit Tests/Tests.CSPROJ', 'all/App/App.cs', 'outside/Tool.csproj', 'all/obj/Untracked.csproj']) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), '');
  }
  for (const args of [['init', '-q'], ['add', 'all/App.slnx', 'all/App', 'all/tests', 'outside']]) assert.equal(spawnSync('git', ['-C', repo, ...args]).status, 0);
  assert.deepEqual(committedProjects(path.join(repo, 'all/App.slnx')).sort(),
    ['all/App/App.csproj', 'all/tests/Ünit Tests/Tests.CSPROJ'].map(file => path.join(repo, file)));
});

test('a failing git ls-files is an error, not a pass', () => {
  assert.throws(() => committedProjects('/repo/App.slnx', () => ({ status: 128, stdout: '', stderr: 'not a git repository' })), /git ls-files failed: not a git repository/);
});

test('reads project paths from dotnet sln list, relative to the solution', () => {
  const runDotnet = () => ({ status: 0, stdout: 'Project(s)\n----------\nsrc/App/App.csproj\ntests/App.UnitTests/App.UnitTests.csproj\n' });
  assert.deepEqual(solutionProjects('/repo/App.slnx', runDotnet), projects);
});

test('a solution with no projects is an error, not a pass', () => {
  const runDotnet = () => ({ status: 0, stdout: 'No projects found in the solution.\n' });
  assert.throws(() => solutionProjects('/repo/App.slnx', runDotnet), /lists no projects/);
});

test('listing a solution with no projects gives none, without throwing', () => {
  const runDotnet = () => ({ status: 0, stdout: 'No projects found in the solution.\n' });
  assert.deepEqual(listProjects('/repo/App.slnx', runDotnet), []);
});

test('a failing dotnet sln list is an error', () => {
  const runDotnet = () => ({ status: 1, stdout: '', stderr: 'Could not find solution' });
  assert.throws(() => solutionProjects('/repo/App.slnx', runDotnet), /dotnet sln list failed: Could not find solution/);
});

test('reads each record, with its project references', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'records-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '1.txt'),
    '/r/tests/App.UnitTests/App.UnitTests.csproj\nIsTestProject=true\nAssemblyName=App.UnitTests\n' +
    'ProjectReferences=/r/src/App/App.csproj|/r/src/a=b/Lib.csproj\n');
  fs.writeFileSync(path.join(dir, '2.txt'), '/r/src/App/App.csproj\nIsTestProject=\nAssemblyName=App\nProjectReferences=\n');
  assert.deepEqual(readRecords(dir).sort((a, b) => a.path.localeCompare(b.path)), [
    { path: '/r/src/App/App.csproj', isTestProject: false, assemblyName: 'App', references: [] },
    { path: '/r/tests/App.UnitTests/App.UnitTests.csproj', isTestProject: true, assemblyName: 'App.UnitTests',
      references: ['/r/src/App/App.csproj', '/r/src/a=b/Lib.csproj'] },
  ]);
});
