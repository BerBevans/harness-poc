// Shared test data for the CI checks.

// One example of every guardrail path the decisions doc lists. The path check and the CODEOWNERS
// template are both tested against it, so a new guardrail added here must be covered by both.
export const GUARDRAIL_EXAMPLES = [
  '.editorconfig', 'src/Tasks/.editorconfig', 'src/relaxed.globalconfig',
  'Directory.Build.props', 'src/Directory.Build.targets', 'Directory.Packages.props',
  'NuGet.Config', 'global.json', '.config/dotnet-tools.json', '.config/factory.json', 'stryker-config.json',
  'tests/coverage.runsettings', '.github/workflows/ci.yml', '.github/CODEOWNERS', '.claude/settings.json',
  'tests/Tasks.ArchitectureTests/LayerTests.cs', 'Dockerfile', 'src/Web/Dockerfile', '.dockerignore',
  'deploy/compose.yaml', 'src/Directory.Build.rsp', 'MSBuild.rsp', 'Directory.Solution.props', 'Directory.Solution.targets',
  'src/App/App.csproj.user', 'after.App.sln.targets', 'before.App.slnx.targets',
  'src/App/obj/App.csproj.x.props', 'build/Traversal.proj.user',
  'CLAUDE.md', 'src/Tasks/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md',
];

// Files that are neither guardrails nor human-owned docs.
export const ORDINARY_EXAMPLES = ['src/Tasks/TaskList.cs', 'tests/Tasks.UnitTests/TaskListTests.cs', 'README.md', 'docs/github.md',
  'docs/dockerfile-notes.md', 'src/Tasks/DeployStatus.cs', 'src/App/App.csproj', 'docs/build.rsp.md'];

export const changed = (...filenames) => filenames.map(filename => ({ filename, status: 'modified' }));

// A fake API that serves `files` in pages of 100, and records the URLs it was asked for.
export function fakeApi(files, { status = 200 } = {}) {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    return { ok: status === 200, status, json: async () => files.slice((page - 1) * 100, page * 100) };
  };
  return { urls, fetchImpl };
}

/** A zip's index, which is all that is read, for files with these names. */
export function zipIndex(names) {
  const entries = names.map(name => {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(Buffer.byteLength(name), 28);
    header.writeUInt16LE(3, 30);
    header.writeUInt16LE(2, 32);
    return Buffer.concat([header, Buffer.from(`${name}extra`)]);
  });
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(4, 16);
  return Buffer.concat([Buffer.from('data'), ...entries, end]);
}
