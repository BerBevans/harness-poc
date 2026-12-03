import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, edit, fakeContext, REPO, write } from './helpers.mjs';
import { evaluate } from '../guard.mjs';
import { blockMessage, findNewSuppressions } from '../rules/suppressions.mjs';

const code = `${REPO}\\src\\Tasks\\TaskService.cs`;
const testCode = `${REPO}\\tests\\Tasks.UnitTests\\TaskTests.cs`;
const project = `${REPO}\\src\\Tasks\\Tasks.csproj`;
const addToProject = text => edit(project, '</PropertyGroup>', `${text}\n</PropertyGroup>`);

decisionTable({
  blocked: [
    ['#pragma warning disable', edit(code, 'var x = 1;', '#pragma warning disable CA1822\nvar x = 1;')],
    ['#nullable disable', edit(code, 'namespace Tasks;', '#nullable disable\nnamespace Tasks;')],
    ['[SuppressMessage]', edit(code, 'public void Run()', '[SuppressMessage("Design", "CA1031")]\npublic void Run()')],
    ['fully qualified SuppressMessage', edit(code, 'a', '[System.Diagnostics.CodeAnalysis.SuppressMessage("x", "y")]')],
    ['[UnconditionalSuppressMessage]', edit(code, 'a', '[UnconditionalSuppressMessage("Trimming", "IL2026")]')],
    ['Stryker disable comment', edit(code, 'return a + b;', '// Stryker disable all\nreturn a + b;')],
    ['xUnit Skip', edit(testCode, '[Fact]', '[Fact(Skip = "flaky")]')],
    ['xUnit v3 Explicit', edit(testCode, '[Fact]', '[Fact(Explicit = true)]')],
    ['Assert.Skip', edit(testCode, 'Arrange();', 'Assert.Skip("later");\nArrange();')],
    ['Assert.SkipWhen', edit(testCode, 'a', 'Assert.SkipWhen(true, "later");')],
    ['NUnit or MSTest [Ignore]', edit(testCode, '[Test]', '[Test, Ignore("later")]')],
    ['NUnit [Explicit]', edit(testCode, '[Test]', '[Explicit]\n[Test]')],
    ['[ExcludeFromCodeCoverage]', edit(code, 'public void Run()', '[ExcludeFromCodeCoverage]\npublic void Run()')],
    ['ExcludeFromCodeCoverage with a justification', edit(code, 'a', '[ExcludeFromCodeCoverage(Justification = "glue")]')],
    ['fully qualified ExcludeFromCodeCoverageAttribute', edit(code, 'a', '[System.Diagnostics.CodeAnalysis.ExcludeFromCodeCoverageAttribute]')],
    ['ExcludeFromCodeCoverage in an attribute list', edit(code, '[Pure]', '[Pure, ExcludeFromCodeCoverage]')],
    ['alias for ExcludeFromCodeCoverage', edit(code, 'a', 'using NoCover = System.Diagnostics.CodeAnalysis.ExcludeFromCodeCoverageAttribute;')],
    ['[DebuggerNonUserCode]', edit(code, 'public void Run()', '[DebuggerNonUserCode]\npublic void Run()')],
    ['[DebuggerHidden]', edit(code, 'public void Run()', '[DebuggerHidden]\npublic void Run()')],
    ['Write of a new file with a pragma', write(`${REPO}\\src\\Tasks\\Other.cs`, '#pragma warning disable\nclass A {}')],
    ['NoWarn property', addToProject('<NoWarn>CA1822</NoWarn>')],
    ['NoWarn on a package reference', edit(project, '<ItemGroup>', '<ItemGroup>\n<PackageReference Include="X" NoWarn="NU1608" />')],
    ['WarningsNotAsErrors', addToProject('<WarningsNotAsErrors>CA2007</WarningsNotAsErrors>')],
    ['TreatWarningsAsErrors', addToProject('<TreatWarningsAsErrors>false</TreatWarningsAsErrors>')],
    ['Nullable', addToProject('<Nullable>disable</Nullable>')],
    ['AnalysisMode', addToProject('<AnalysisMode>None</AnalysisMode>')],
    ['AnalysisModeSecurity', addToProject('<AnalysisModeSecurity>None</AnalysisModeSecurity>')],
    ['AnalysisLevel', addToProject('<AnalysisLevel>none</AnalysisLevel>')],
    ['EnforceCodeStyleInBuild', addToProject('<EnforceCodeStyleInBuild>false</EnforceCodeStyleInBuild>')],
    ['RunAnalyzersDuringBuild', addToProject('<RunAnalyzersDuringBuild>false</RunAnalyzersDuringBuild>')],
    ['WarningLevel', addToProject('<WarningLevel>0</WarningLevel>')],
    ['NuGetAudit', addToProject('<NuGetAudit>false</NuGetAudit>')],
    ['NuGetAuditMode', addToProject('<NuGetAuditMode>direct</NuGetAuditMode>')],
    ['CodeAnalysisRuleSet', addToProject('<CodeAnalysisRuleSet>relaxed.ruleset</CodeAnalysisRuleSet>')],
    ['RunSettingsFilePath', addToProject('<RunSettingsFilePath>coverage.runsettings</RunSettingsFilePath>')],
    ['VSTestSetting', addToProject('<VSTestSetting>coverage.runsettings</VSTestSetting>')],
    ['TreatAsLocalProperty', edit(project, '<Project Sdk="Microsoft.NET.Sdk">', '<Project Sdk="Microsoft.NET.Sdk" TreatAsLocalProperty="CustomAfterMicrosoftCommonTargets">')],
    ['EnableNETAnalyzers', addToProject('<EnableNETAnalyzers>false</EnableNETAnalyzers>')],
    ['CodeAnalysisTreatWarningsAsErrors', addToProject('<CodeAnalysisTreatWarningsAsErrors>false</CodeAnalysisTreatWarningsAsErrors>')],
    ['VSTestTestCaseFilter', addToProject('<VSTestTestCaseFilter>Category!=Slow</VSTestTestCaseFilter>')],
    ['VSTestCLIRunSettings', addToProject('<VSTestCLIRunSettings>x</VSTestCLIRunSettings>')],
    ['TestingPlatformCommandLineArguments', addToProject('<TestingPlatformCommandLineArguments>--filter x</TestingPlatformCommandLineArguments>')],
    ['import of a file not named .props or .targets', edit(project, '<ItemGroup>', '<Import Project="relaxed.xml" />\n<ItemGroup>')],
    ['import with Sdk= inside another attribute', edit(project, '<ItemGroup>', '<Import Project="relaxed.xml" Label="Sdk=x" />\n<ItemGroup>')],
    ['import with a .props name inside another attribute', edit(project, '<ItemGroup>', '<Import Label="Project=\'a.props\'" Project="relaxed.xml" />\n<ItemGroup>')],
    ['import of a list ending in .props', edit(project, '<ItemGroup>', '<Import Project="relaxed.xml;x.props" />\n<ItemGroup>')],
    // Fails safe: only Directory.Build.props uses it, which the owner edits, and the scan exempts the owner.
    ['import through a property function', edit(project, '<ItemGroup>', '<Import Project="$([MSBuild]::GetPathOfFileAbove(\'Directory.Build.props\', \'$(MSBuildThisFileDirectory)../\'))" />\n<ItemGroup>')],
    ['import with only an Sdk', edit(project, '<ItemGroup>', '<Import Sdk="Some.Sdk" Version="1.0" Project="../../relaxed.xml" />\n<ItemGroup>')],
    ['property in an imported props file', write(`${REPO}\\build\\relaxed.props`, '<Project><PropertyGroup><NoWarn>CS1591</NoWarn></PropertyGroup></Project>')],
    ['[GeneratedCode] in hand-written code', edit(code, 'a', '[GeneratedCode("tool", "1.0")]')],
    ['[CompilerGenerated]', edit(code, 'a', '[System.Runtime.CompilerServices.CompilerGenerated]')],
    ['ExcludeFromCodeCoverage in a file named like generated code', write(`${REPO}\\src\\Tasks\\Model.g.cs`, '[ExcludeFromCodeCoverage]\nclass A {}')],
    ['pragma in a Designer.cs outside migrations', write(`${REPO}\\src\\Tasks\\Calculator.Designer.cs`, '#pragma warning disable\nclass A {}')],
    ['any other pragma in a migration file', write(`${REPO}\\src\\Data\\Migrations\\X.Designer.cs`, '#pragma warning disable 612, 618, CA1822')],
    ['#nullable disable in the migration itself', write(`${REPO}\\src\\Data\\Migrations\\20261122_Init.cs`, '#nullable disable\nclass A {}')],
    ['#nullable disable with a target in a designer file', write(`${REPO}\\src\\Data\\Migrations\\X.Designer.cs`, '#nullable disable warnings')],
    ['#nullable disable in a Designer.cs outside migrations', write(`${REPO}\\src\\Tasks\\Form.Designer.cs`, '#nullable disable')],
    ['widening an existing pragma', edit(code, '#pragma warning disable CA1822', '#pragma warning disable CA1822, CA2000, S3776')],
    ['swapping one pragma for another', edit(code, '#pragma warning disable CA1822', '#pragma warning disable S3776')],
    ['NUnit Assert.Ignore', edit(testCode, 'Arrange();', 'Assert.Ignore("later");\nArrange();')],
    ['Assert.Inconclusive', edit(testCode, 'Arrange();', 'Assert.Inconclusive();\nArrange();')],
    ['removing a restore', edit(code, '#pragma warning restore CA1822\n', '')],
    ['SuppressMessage through an alias', edit(code, 'a', 'using Quiet = System.Diagnostics.CodeAnalysis.SuppressMessageAttribute;')],
    ['qualified NUnit Ignore', edit(testCode, '[Test]', '[NUnit.Framework.Ignore("later")]\n[Test]')],
    ['TestCase with Ignore =', edit(testCode, '[TestCase(1)]', '[TestCase(1, Ignore = "flaky")]')],
    ['qualified NUnit Explicit', edit(testCode, '[Test]', '[NUnit.Framework.Explicit]\n[Test]')],
    ['a pragma in a Razor component', write(`${REPO}\\src\\Web\\Pages\\Index.razor`, '@{ #pragma warning disable CS8602 }')],
    ['a Compile item in a project file', edit(project, '<ItemGroup>', '<ItemGroup>\n<Compile Include="..\\docs\\helper.txt" />')],
    ['a Compile Remove in a project file', edit(project, '<ItemGroup>', '<ItemGroup>\n<Compile Remove="Legacy\\**" />')],
    ['a package reference with a version', edit(project, '<ItemGroup>', '<ItemGroup>\n<PackageReference Include="Newtonsoft.Json" Version="13.0.3" />')],
    ['a VersionOverride', edit(project, '<ItemGroup>', '<ItemGroup>\n<PackageReference Include="Newtonsoft.Json" VersionOverride="13.0.3" />')],
    ['a PackageDownload', edit(project, '<ItemGroup>', '<ItemGroup>\n<PackageDownload Include="Newtonsoft.Json" />')],
    ['an import of a versioned SDK', edit(project, '<ItemGroup>', '<Import Project="Sdk.props" Sdk="Some.Sdk" Version="1.0" />\n<ItemGroup>')],
    ['an import of an SDK with a minimum version', edit(project, '<ItemGroup>', '<Import Project="Sdk.props" Sdk="Some.Sdk" MinimumVersion="1.0" />\n<ItemGroup>')],
    ['a versioned SDK on the project', edit(project, '<Project Sdk="Microsoft.NET.Sdk">', '<Project Sdk="Some.Sdk/1.0">')],
    ['a versioned SDK in an SDK list', edit(project, '<Project Sdk="Microsoft.NET.Sdk">', "<Project Sdk='Microsoft.NET.Sdk;Some.Sdk/1.0'>")],
    ['an Sdk element', edit(project, '<ItemGroup>', '<Sdk Name="Some.Sdk" />\n<ItemGroup>')],
    ['turning central package management off', addToProject('<ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally>')],
    ['turning version overrides back on', addToProject('<CentralPackageVersionOverrideEnabled>true</CentralPackageVersionOverrideEnabled>')],
    ['another restore feed', addToProject('<RestoreAdditionalProjectSources>https://example.org/feed</RestoreAdditionalProjectSources>')],
    ['restore sources', addToProject('<RestoreSources>https://example.org/feed</RestoreSources>')],
    ['a NuGet setting', addToProject('<NuGetLockFilePath>other.json</NuGetLockFilePath>')],
    ['a PackageVersion item in a project file', edit(project, '<ItemGroup>', '<ItemGroup>\n<PackageVersion Include="Newtonsoft.Json">\n<Version>13.0.3</Version>\n</PackageVersion>')],
    ['a GlobalPackageReference in a project file', edit(project, '<ItemGroup>', '<ItemGroup>\n<GlobalPackageReference Include="Some.Analyzer" />')],
    ['a reference to a project not named .csproj', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference Include="../Lib/Lib.fsproj" />')],
    ['a ProjectReference split across lines', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference\nInclude="../Lib/Lib.csproj" />')],
    ['a package setting in a project of another kind', write(`${REPO}\\src\\Lib\\Lib.fsproj`, '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><ManagePackageVersionsCentrally>false</ManagePackageVersionsCentrally></PropertyGroup></Project>')],
    ['a character reference hiding a /', edit(project, '<Project Sdk="Microsoft.NET.Sdk">', '<Project Sdk="Some.Sdk&#47;1.0">')],
    ['a project Sdk with its value on the next line', edit(project, '<Project Sdk="Microsoft.NET.Sdk">', '<Project Sdk=\n"Some.Sdk/1.0">')],
    ['an import Sdk with its value broken inside the quotes', edit(project, '<ItemGroup>', '<Import Project="Sdk.props" Sdk="\nSome.Sdk/1.0" />\n<ItemGroup>')],
    ['a task output that creates PackageVersion items', edit(project, '</Project>', '<Target Name="A" BeforeTargets="CollectPackageReferences">\n<CreateItem Include="@(Helper)"><Output TaskParameter="Include" ItemName="PackageVersion" /></CreateItem>\n</Target>\n</Project>')],
    ['a task output that sets an internal NuGet property', edit(project, '</Project>', '<Target Name="A">\n<CreateProperty Value="false"><Output TaskParameter="Value" PropertyName="_CentralPackageVersionsEnabled" /></CreateProperty>\n</Target>\n</Project>')],
    ['a task output with its name on the next line', edit(project, '</Project>', '<Target Name="A">\n<CreateItem Include="@(Helper)"><Output TaskParameter="Include" ItemName=\n"PackageVersion" /></CreateItem>\n</Target>\n</Project>')],
    ['an output item name built from an empty property', edit(project, '<ItemGroup>', '<ItemGroup>\n<Output TaskParameter="Include" ItemName="Pack$(Nothing)ageVersion" />')],
    ['an output item name with an escaped character', edit(project, '<ItemGroup>', '<ItemGroup>\n<Output TaskParameter="Include" ItemName="%50ackageVersion" />')],
    ['an output property name taken from a property', edit(project, '<ItemGroup>', '<ItemGroup>\n<Output TaskParameter="Value" PropertyName="$(Kind)" />')],
    ['a property list with an expanded name', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference Include="../A/A.csproj" AdditionalProperties="Configuration=Debug;ManagePackage$(E)VersionsCentrally=false" />')],
    ['a property list with an escaped name', edit(project, '<ItemGroup>', '<ItemGroup>\n<MSBuild Projects="../A/A.csproj" Properties="%4DanagePackageVersionsCentrally=false" />')],
    ['a property list that is only a property', edit(project, '<ItemGroup>', '<ItemGroup>\n<MSBuild Projects="../A/A.csproj" Targets="Restore" Properties="$(P)" />')],
    ['a property list from items', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference Include="../A/A.csproj" AdditionalProperties="@(Settings)" />')],
    ['a SetConfiguration from a property', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference Include="../A/A.csproj" SetConfiguration="$(P)" />')],
    ['AdditionalProperties as item metadata', edit(project, '<ItemGroup>', '<ItemGroup>\n<AdditionalProperties>ManagePackageVersionsCentrally=false</AdditionalProperties>')],
    ['an internal NuGet property', addToProject('<_CentralPackageVersionsEnabled>false</_CentralPackageVersionsEnabled>')],
    ['a version split from its value', edit(project, '<ItemGroup>', '<ItemGroup>\n<PackageReference Include="Newtonsoft.Json" Version\n="13.0.3" />')],
    ['a solution entry for another kind of project', edit(`${REPO}\\HouseTodoList.slnx`, '</Folder>', '<Project Path="src/Lib/Lib.fsproj" />\n</Folder>')],
    ['a solution entry with its path on the next line', edit(`${REPO}\\HouseTodoList.slnx`, '</Folder>', '<Project\nPath="src/Lib/Lib.csproj" />\n</Folder>')],
    ['a .sln entry for another kind of project', edit(`${REPO}\\App.sln`, 'Global', 'Project("{F2A71F9B-5D33-465A-A702-920D77279786}") = "Lib", "src\\Lib\\Lib.fsproj", "{11111111-1111-1111-1111-111111111111}"\nGlobal')],
    ['central management off through a reference\'s properties', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference Include="../A/A.csproj" AdditionalProperties="ManagePackageVersionsCentrally=false" />')],
    ['shell append of a pragma', bash('echo "#pragma warning disable" >> src/Tasks/TaskService.cs')],
    // bash's reading of the words, and backslash escapes that printf and echo -e decode.
    ["a pragma in $'...' with \\x23", bash(String.raw`printf $'\x23pragma warning disable CS1591\n' >> src/Tasks/TaskService.cs`)],
    ['a pragma in a printf format with \\x23', bash(String.raw`printf '\x23pragma warning disable CS1591\n' >> src/Tasks/TaskService.cs`)],
    ['a pragma from echo -e with an octal escape', bash(String.raw`echo -e '\043pragma warning disable CS1591' >> src/Tasks/TaskService.cs`)],
    ['a pragma quoted in parts', bash(`echo '#pragma warn'"ing disable CS1591" >> src/Tasks/TaskService.cs`)],
    ['a pragma split across echo arguments', bash(`echo '#pragma' warning disable CS1591 >> src/Tasks/TaskService.cs`)],
    ['a Skip split across echo arguments', bash(`echo '[Fact(Skip' '= "x")]' >> tests/Tasks.Tests/TaskTests.cs`)],
    ['a printf pragma next to an escape with no character',
      bash(String.raw`printf '\x23pragma warning disable CS1591\n\UFFFFFFFF' >> src/Tasks/TaskService.cs`)],
    // The command is scanned once per kind of file it writes, so each kind must still be checked.
    ['a pragma written after a write to a file it doesn\'t apply to',
      bash('echo x > notes.txt; echo "#pragma warning disable" >> src/Tasks/TaskService.cs')],
    ['the EF Core pragma written to a migration and to a code file',
      bash("cat > src/Data/Migrations/X.Designer.cs <<'EOF'\n#pragma warning disable 612, 618\nEOF\ncp src/Data/Migrations/X.Designer.cs src/Tasks/TaskService.cs")],
  ],
  allowed: [
    ['moving an existing pragma', edit(code, '#pragma warning disable CA1822\nvoid A() {}', 'void B() {}\n#pragma warning disable CA1822\nvoid A() {}')],
    ['removing a suppression', edit(code, '#pragma warning disable CA1822\n', '')],
    ['#pragma warning restore', edit(code, 'a', '#pragma warning restore CA1822')],
    ['#nullable enable', edit(code, 'a', '#nullable enable')],
    ['LINQ Skip', edit(code, 'items', 'items.Skip(10).Take(5)')],
    ['[DebuggerStepThrough], which coverage still measures', edit(code, 'a', '[DebuggerStepThrough]')],
    ['[DebuggerDisplay]', edit(code, 'a', '[DebuggerDisplay("{Name}")]')],
    ['the EF Core pragma in a migration designer file', write(`${REPO}\\src\\Data\\Migrations\\20261122_Init.Designer.cs`, '// <auto-generated />\n#pragma warning disable 612, 618\nclass A {}')],
    ['the EF Core pragma in a model snapshot', write(`${REPO}\\src\\Data\\Migrations\\AppDbContextModelSnapshot.cs`, '#pragma  warning disable 612, 618')],
    ['EF Core\'s #nullable disable in a model snapshot', write(`${REPO}\\src\\Data\\Migrations\\AppDbContextModelSnapshot.cs`, '// <auto-generated />\n#nullable disable\n#pragma warning disable 612, 618')],
    ['an untouched restore', edit(code, 'class A {}', 'class A { }')],
    ['pragma mentioned in markdown', write(`${REPO}\\docs\\notes.md`, 'never use #pragma warning disable')],
    ['import of a props file, or an Sdk import', edit(project, '<ItemGroup>', '<Import Project="$(RepoRoot)/build/common.props" />\n<Import Project="Sdk.targets" Sdk="Microsoft.NET.Sdk" />\n<Import Sdk="Microsoft.NET.Sdk" Project="Sdk.props" />\n<ItemGroup>')],
    ['package reference in a csproj', edit(project, '<ItemGroup>', '<ItemGroup>\n<PackageReference Include="Vogen" />')],
    ['an SDK with no version', edit(project, '<Project Sdk="Microsoft.NET.Sdk">', '<Project Sdk="Microsoft.NET.Sdk.Web">')],
    ['the project\'s own version and an assembly version', addToProject('<Version>1.2.0</Version>\n<AssemblyVersion>1.2.0.0</AssemblyVersion>')],
    ['a task output to an ordinary item or property', edit(project, '</Project>', '<Target Name="A">\n<CreateItem Include="@(Content)"><Output TaskParameter="Include" ItemName="Assets" /></CreateItem>\n<CreateProperty Value="x"><Output TaskParameter="Value" PropertyName="BuildLabel" /></CreateProperty>\n</Target>\n</Project>')],
    ['the XML declaration', write(`${REPO}\\build\\common.props`, '<?xml version="1.0" encoding="utf-8"?>\n<Project></Project>')],
    ['a reference to a .csproj', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference Include="../Core/Core.csproj" />')],
    ['a solution entry for a .csproj, and a folder', edit(`${REPO}\\HouseTodoList.slnx`, '</Folder>', '<Project Path="src/Lib/Lib.csproj" />\n</Folder>\n<Folder Name="/docs/">')],
    ['a .sln entry for a .csproj, and a solution folder', edit(`${REPO}\\App.sln`, 'Global', 'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Lib", "src\\Lib\\Lib.csproj", "{11111111-1111-1111-1111-111111111111}"\nProject("{2150E333-8FDC-42A3-9474-1A3956D46DE8}") = "src", "src", "{22222222-2222-2222-2222-222222222222}"\nGlobal')],
    ['a condition that reads a restore property', edit(project, '<ItemGroup>', '<ItemGroup Condition="\'$(RestoreLockedMode)\' == \'true\'">')],
    ['a property list whose values use properties', edit(project, '<ItemGroup>', '<ItemGroup>\n<ProjectReference Include="../A/A.csproj" AdditionalProperties="Configuration=$(Configuration);Label=%(Identity)" SetConfiguration="Configuration=Release" />')],
    ['EF Core fluent Ignore', edit(code, 'a', 'builder.Entity<TaskItem>().Ignore(t => t.Cached);')],
    ['EF Core fluent Ignore on its own line', edit(code, 'a', '    .Ignore(t => t.Cached)')],
    ['grep for pragmas', bash('grep -rn "#pragma warning disable" src')],
    ['a decoded heading written to a markdown file', bash(String.raw`printf '\x23 Notes\n' >> docs/notes.md`)],
    ['a commit message starting with Ignore after a code edit',
      bash(`sed -i 's/Foo/Bar/' src/Tasks/TaskService.cs && git commit -am "Ignore case in task names"`)],
    ['an escape with no character, after a code edit', bash(String.raw`sed -i 's/a/b/' src/Tasks/TaskService.cs; printf '\UFFFFFFFF'`)],
    ['rewriting a file that already had a pragma', write(code, '#pragma warning disable CA1822\nclass B {}\n#pragma warning restore CA1822')],
  ],
  context: fakeContext({ files: { [code]: '#pragma warning disable CA1822\nclass A {}\n#pragma warning restore CA1822' } }),
});

test('findNewSuppressions reports each kind found, for the CI diff scan', () => {
  const added = '#pragma warning disable CA1\n#nullable disable';
  assert.deepEqual(findNewSuppressions('src/a.cs', added), ['#pragma warning disable', '#nullable disable']);
});

test('the block message names what each kind of finding needs instead', () => {
  const step = 'Next step.';
  assert.equal(blockMessage(['#pragma warning disable'], step),
    "Blocked: this change adds a suppression (#pragma warning disable). Fix the underlying warning or test instead. If you believe it is needed, don't add it. Next step.");
  assert.match(blockMessage(['[ExcludeFromCodeCoverage]'], step), /^Blocked: this change excludes code from coverage \(\[ExcludeFromCodeCoverage\]\)\. Write tests for that code instead\./);
  assert.match(blockMessage(['TreatAsLocalProperty', 'NoWarn'], step),
    /^Blocked: this change sets a build setting \(TreatAsLocalProperty, NoWarn\) that only the shared Directory\.Build\.props may set\. Remove it from the project file\./);
  assert.doesNotMatch(blockMessage(['NoWarn'], step), /suppression|underlying warning/);
});

test('a block with two kinds gives one sentence each, opening with Blocked once', () => {
  const message = blockMessage(['[DebuggerHidden]', '#nullable disable'], 'Next step.');
  assert.match(message, /^Blocked: this change adds a suppression \(#nullable disable\)\..* This change also excludes code from coverage \(\[DebuggerHidden\]\)\./);
  assert.equal(message.match(/Blocked/g).length, 1);
});

test('the hook blocks a coverage exclusion with the coverage wording', () => {
  const reason = evaluate(write(`${REPO}\\src\\New.cs`, '[ExcludeFromCodeCoverage]\nclass A {}'), fakeContext());
  assert.match(reason, /excludes code from coverage/);
});

test('the first Write of a file with a pragma is blocked when nothing was there before', () => {
  assert.ok(evaluate(write(`${REPO}\\src\\New.cs`, '#pragma warning disable'), fakeContext()));
});
