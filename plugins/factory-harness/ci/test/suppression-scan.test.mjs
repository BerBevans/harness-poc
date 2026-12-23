import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, parsePatch, run } from '../suppression-scan.mjs';
import { fakeApi } from './helpers.mjs';

const OWNER = { login: 'owner', id: 1001, type: 'User' };
const AGENT = { login: 'factory-implementer[bot]', id: 2002, type: 'Bot' };
const DEPENDABOT = { login: 'dependabot[bot]', id: 49699333, type: 'Bot' };

// A changed file as the API returns it, built from the diff lines after the hunk header.
function diff(filename, lines, { startLine = 1, status = 'modified' } = {}) {
  const additions = lines.filter(l => l.startsWith('+')).length;
  return { filename, status, additions, deletions: lines.filter(l => l.startsWith('-')).length,
    patch: [`@@ -${startLine},10 +${startLine},10 @@`, ...lines].join('\n') };
}

const scan = (author, files) => evaluate({ author, files, changedFileCount: files.length, exemptUserIds: [OWNER.id] });

test('a new pragma in C# fails, pointing at its line in the new file', () => {
  const file = diff('src/Tasks/TaskList.cs', [' namespace Tasks;', '+#pragma warning disable CA1822', ' public class TaskList'], { startLine: 20 });
  const result = scan(AGENT, [file]);
  assert.equal(result.passed, false);
  assert.equal(result.lines[0], '::error file=src/Tasks/TaskList.cs,line=21::Adds a suppression: #pragma warning disable.');
  assert.match(result.lines.at(-1), /fix the underlying warning or test instead/);
});

test('every C# rule the hook has is applied', () => {
  const added = [
    '+#nullable disable', '+[SuppressMessage("x", "y")]', '+// Stryker disable all', '+[Fact(Skip = "later")]',
    '+[Test, Explicit]', '+Assert.Skip("no");', '+[Ignore]', '+[ExcludeFromCodeCoverage]', '+[DebuggerNonUserCode]',
    '+[DebuggerHidden]',
  ];
  const result = scan(AGENT, [diff('src/A.cs', added)]);
  assert.equal(result.passed, false);
  assert.equal(result.lines.length - 1, added.length);
});

test('a build setting in a project file fails, without calling it a suppression', () => {
  const result = scan(AGENT, [diff('src/Tasks/Tasks.csproj', ['+    <NoWarn>CS1591</NoWarn>'])]);
  assert.equal(result.lines[0],
    '::error file=src/Tasks/Tasks.csproj,line=1::Sets NoWarn, a build setting only the shared Directory.Build.props may set.');
  assert.match(result.lines.at(-1), /remove them from project files/);
});

test('a coverage exclusion in C# is described as one, not as a suppression', () => {
  const result = scan(AGENT, [diff('src/A.cs', ['+[ExcludeFromCodeCoverage]'])]);
  assert.equal(result.lines[0], '::error file=src/A.cs,line=1::Excludes code from coverage: [ExcludeFromCodeCoverage].');
  assert.match(result.lines.at(-1), /needs tests instead/);
});

test('pointing a test project at run settings fails, since they can exclude code from coverage', () => {
  const result = scan(AGENT, [diff('tests/A.UnitTests/A.UnitTests.csproj', ['+    <RunSettingsFilePath>x.runsettings</RunSettingsFilePath>'])]);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /Sets RunSettingsFilePath/);
});

test('marking a property local in a project file fails, since it can unhook the build settings', () => {
  const result = scan(AGENT, [diff('src/Tasks/Tasks.csproj', ['+<Project Sdk="Microsoft.NET.Sdk" TreatAsLocalProperty="CustomAfterMicrosoftCommonTargets">'])]);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /Sets TreatAsLocalProperty/);
});

test('switching a setting on in a project file also fails, as dotnet new does with Nullable', () => {
  const result = scan(AGENT, [diff('src/New/New.csproj', ['+    <Nullable>enable</Nullable>'], { status: 'added' })]);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /Sets Nullable/);
});

test('project-file rules do not apply to C#, nor C# rules to project files', () => {
  const files = [diff('src/A.cs', ['+var noWarn = "<NoWarn>";']), diff('src/A.csproj', ['+<!-- #pragma warning disable -->'])];
  assert.equal(scan(AGENT, files).passed, true);
});

test('a suppression moved within a file passes', () => {
  const file = diff('src/A.cs', ['-#pragma warning disable CA1822', ' class A {}', '+#pragma warning disable CA1822']);
  assert.equal(scan(AGENT, [file]).passed, true);
});

test('a suppression moved to another file passes', () => {
  const files = [
    diff('src/Old.cs', ['-#pragma warning disable CA1822']),
    diff('src/New.cs', ['+#pragma warning disable CA1822']),
  ];
  assert.equal(scan(AGENT, files).passed, true);
});

test('one removed and two added fails, reporting the one left over', () => {
  const files = [
    diff('src/A.cs', ['-#pragma warning disable CA1822']),
    diff('src/B.cs', ['+#pragma warning disable CA1822']),
    diff('src/C.cs', ['+#pragma warning disable CA1822']),
  ];
  const result = scan(AGENT, files);
  assert.equal(result.passed, false);
  assert.deepEqual(result.lines.slice(0, -1).map(l => l.split('::')[1]), ['error file=src/C.cs,line=1']);
});

test('a different suppression removed does not pay for one added', () => {
  const file = diff('src/A.cs', ['-#nullable disable', '+#pragma warning disable CA1822']);
  assert.equal(scan(AGENT, [file]).passed, false);
});

test('a suppression split across lines is still caught', () => {
  const file = diff('tests/ATests.cs', ['+[Test,', '+ Ignore]']);
  const result = scan(AGENT, [file]);
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /line=2::Adds a suppression: \[Ignore\]/);
});

test('files named like generated code are scanned; other file types are not', () => {
  assert.equal(scan(AGENT, [diff('src/A.Designer.cs', ['+#pragma warning disable'])]).passed, false);
  assert.equal(scan(AGENT, [diff('src/Model.g.cs', ['+[ExcludeFromCodeCoverage]'])]).passed, false);
  assert.equal(scan(AGENT, [diff('docs/suppressions.md', ['+Never write #pragma warning disable.'])]).passed, true);
});

test('only EF Core\'s pragma and #nullable disable pass, and only in a migration designer file or snapshot', () => {
  const ef = '+#pragma warning disable 612, 618';
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/1_Init.Designer.cs', [ef])]).passed, true);
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/AppModelSnapshot.cs', [ef])]).passed, true);
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/1_Init.Designer.cs', [`${ef}, CA1822`])]).passed, false);
  assert.equal(scan(AGENT, [diff('src/Data/Init.Designer.cs', [ef])]).passed, false);
  const nullable = '+#nullable disable';
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/1_Init.Designer.cs', [nullable])]).passed, true);
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/AppModelSnapshot.cs', [nullable])]).passed, true);
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/1_Init.cs', [nullable])]).passed, false, 'the migration itself');
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/AppModelSnapshot.cs', ['+#nullable disable warnings'])]).passed, false);
  assert.equal(scan(AGENT, [diff('src/Data/Init.Designer.cs', [nullable])]).passed, false);
  // A line removed from an EF Core file earns no credit, so the allowance can't move a suppression elsewhere.
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/1_Init.Designer.cs', ['-#nullable disable']), diff('src/Data/A.cs', [nullable])]).passed, false);
  assert.equal(scan(AGENT, [diff('src/Data/Migrations/1_Init.Designer.cs', ['-#pragma warning disable 612, 618']), diff('src/Data/A.cs', [ef])]).passed, false);
});

test('widening or swapping a suppression fails, pointing at the new line', () => {
  const widened = scan(AGENT, [diff('src/A.cs', ['-#pragma warning disable CA1822', '+#pragma warning disable CA1822, CA2000'])]);
  assert.equal(widened.passed, false);
  assert.match(widened.lines[0], /file=src\/A\.cs,line=1::Adds a suppression: #pragma warning disable/);
  assert.equal(scan(AGENT, [diff('src/A.cs', ['-#pragma warning disable CA1822', '+#pragma warning disable S3776'])]).passed, false);
  assert.equal(scan(AGENT, [diff('src/A.cs', ['-  #pragma   warning disable CA1822', '+#pragma warning disable CA1822'])]).passed, true);
});

test('a removed restore fails, unless an equal one is added, as when moving it', () => {
  const removed = scan(AGENT, [diff('src/A.cs', ['-#pragma warning restore CA1822'])]);
  assert.equal(removed.passed, false);
  assert.match(removed.lines[0], /file=src\/A\.cs::Removes a #pragma warning restore/);
  assert.equal(scan(AGENT, [diff('src/A.cs', ['-#pragma warning restore CA1822', ' x', '+#pragma warning restore CA1822'])]).passed, true);
});

test('a restore moved to another file, or a removed nullable restore, fails', () => {
  const moved = [diff('src/A.cs', ['-#pragma warning restore CA1822']), diff('src/B.cs', ['+#pragma warning restore CA1822'])];
  assert.equal(scan(AGENT, moved).passed, false);
  assert.equal(scan(AGENT, [diff('src/A.cs', ['-#nullable restore'])]).passed, false);
});

test('a Compile item in a project file and a pragma in Razor fail', () => {
  assert.equal(scan(AGENT, [diff('src/App/App.csproj', ['+<Compile Include="notes.txt" />'])]).passed, false);
  assert.equal(scan(AGENT, [diff('src/Web/Index.razor', ['+@{ #pragma warning disable CS8602 }'])]).passed, false);
});

test('a solution entry for a project that is not a .csproj fails, with its own description', () => {
  const slnx = scan(AGENT, [diff('App.slnx', ['+    <Project Path="src/Lib/Lib.fsproj" />'])]);
  assert.equal(slnx.passed, false);
  assert.match(slnx.lines[0], /line=1::Adds a solution entry not named \.csproj; only \.csproj projects may be added\./);
  const sln = scan(AGENT, [diff('App.sln', ['+Project("{F2A71F9B-5D33-465A-A702-920D77279786}") = "Lib", "src\\Lib\\Lib.fsproj", "{11111111-1111-1111-1111-111111111111}"'])]);
  assert.equal(sln.passed, false);
  assert.equal(scan(AGENT, [diff('App.slnx', ['+    <Project Path="src/Lib/Lib.csproj" />'])]).passed, true);
});

test('the owner and Dependabot are exempt', () => {
  const files = [diff('src/A.cs', ['+#pragma warning disable'])];
  assert.deepEqual(scan(OWNER, files).lines, ['owner is exempt from the suppression scan.']);
  assert.equal(scan(DEPENDABOT, files).passed, true);
});

const SHA = 'a'.repeat(40);

test('fails closed when a scanned file has no diff, whatever its counts', () => {
  for (const file of [
    { filename: 'src/Big.cs', status: 'modified', additions: 5000, deletions: 0 },
    { filename: 'src/Big.cs', status: 'modified', additions: 5000, deletions: 10 },
    { filename: 'src/Shorter.cs', status: 'modified', additions: 0, deletions: 9000 }, // a restore may be among them
    { filename: 'src/Utf16.cs', status: 'added', additions: 0, deletions: 0 },
    { filename: 'src/Utf16.cs', status: 'modified', additions: 0, deletions: 0 },
    { filename: 'src/App.csproj', status: 'modified', additions: 0, deletions: 0 },
    { filename: 'src/New.cs', previous_filename: 'src/Old.cs', status: 'renamed', additions: 0, deletions: 0 },
  ]) {
    const result = scan(AGENT, [{ sha: SHA, ...file }]);
    assert.equal(result.passed, false, JSON.stringify(file));
    assert.match(result.lines[0], /GitHub didn't return this file's diff/);
  }
});

test('a missing diff is harmless for a removed or empty file, or a file type not scanned', () => {
  const files = [
    { filename: 'src/Gone.cs', status: 'removed', additions: 0, deletions: 900, sha: SHA },
    { filename: 'src/GoneUtf16.cs', status: 'removed', additions: 0, deletions: 0, sha: SHA },
    { filename: 'src/Empty.cs', status: 'added', additions: 0, deletions: 0, sha: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391' },
    { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0, sha: SHA },
    { filename: 'data/big.json', status: 'modified', additions: 9000, deletions: 0, sha: SHA },
  ];
  assert.equal(scan(AGENT, files).passed, true);
});

test('a file renamed from a path scanned another way fails, with or without a diff', () => {
  const renamed = { filename: 'src/Was.cs', previous_filename: 'notes/was.txt', status: 'renamed', sha: SHA };
  for (const file of [{ ...renamed, additions: 0, deletions: 0 }, { ...renamed, additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n a\n+b' }]) {
    const result = scan(AGENT, [file]);
    assert.equal(result.passed, false);
    assert.match(result.lines[0], /file=src\/Was\.cs::This was renamed from notes\/was\.txt/);
  }
});

test('run passes a rename only when the old path holds the same content on the base branch', async () => {
  const files = [{ filename: 'src/New.cs', previous_filename: 'src/A#1/Old.cs', status: 'renamed', additions: 0, deletions: 0, sha: SHA }];
  const event = { pull_request: { number: 7, user: AGENT, changed_files: 1, head: { sha: 'c'.repeat(40) }, base: { sha: 'b'.repeat(40) } } };
  const env = { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_API_URL: 'https://api.test', GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't', EXEMPT_USER_IDS: String(OWNER.id) };
  const runWith = (oldSha, status = 200, author = AGENT) => {
    const list = fakeApi(files);
    const fetchImpl = async url => {
      if (!url.includes('/contents/')) return list.fetchImpl(url);
      assert.equal(url, `https://api.test/repos/o/r/contents/src/A%231/Old.cs?ref=${'b'.repeat(40)}`);
      return { ok: status === 200, status, json: async () => ({ sha: oldSha }) };
    };
    return run({ env, readEvent: () => ({ pull_request: { ...event.pull_request, user: author }, sender: author }), fetchImpl });
  };
  assert.equal((await runWith(SHA)).passed, true);
  assert.equal((await runWith('d'.repeat(40))).passed, false);
  await assert.rejects(runWith(SHA, 404), /404.*needs contents: read.*update the branch/);
  assert.equal((await runWith(SHA, 404, OWNER)).passed, true, "an exempt author's renames are not looked up");
});

test('fails closed when not every changed file was listed', () => {
  const result = evaluate({ author: AGENT, files: [], changedFileCount: 4000, exemptUserIds: [OWNER.id] });
  assert.equal(result.passed, false);
});

test('parsePatch tracks new-file line numbers across hunks, skipping removed lines', () => {
  const patch = ['@@ -1,3 +1,3 @@', ' a', '-b', '+c', '@@ -40,2 +40,3 @@', ' x', '+y', '\\ No newline at end of file'].join('\n');
  const { addedText, removedText, lineStarts } = parsePatch(patch);
  assert.equal(addedText, 'c\ny');
  assert.equal(removedText, 'b');
  assert.deepEqual(lineStarts, [{ offset: 0, line: 2 }, { offset: 2, line: 41 }]);
});

test('run scans the PR from the event, and refuses pull_request', async () => {
  const env = {
    GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: 'event.json', GITHUB_API_URL: 'https://api',
    GITHUB_REPOSITORY: 'o/r', GITHUB_TOKEN: 't', EXEMPT_USER_IDS: '1001',
  };
  const readEvent = () => ({ pull_request: { number: 7, user: AGENT, changed_files: 1 } });
  const api = fakeApi([diff('src/A.cs', ['+#pragma warning disable'])]);
  assert.equal((await run({ env, readEvent, fetchImpl: api.fetchImpl })).passed, false);
  await assert.rejects(run({ env: { ...env, GITHUB_EVENT_NAME: 'pull_request' }, readEvent, fetchImpl: api.fetchImpl }),
    /suppression scan must run on pull_request_target/);
});
