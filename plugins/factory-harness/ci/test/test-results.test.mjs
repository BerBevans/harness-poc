import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { evaluate, MESSAGE_LIMIT, NAME_LIMIT, parseTrx } from '../test-results.mjs';

// A TRX file shaped like the one VSTest writes, with the misleading counters it really produces:
// notExecuted="0" even though a test was skipped.
function trx(assembly, tests) {
  const storage = `/repo/tests/${assembly}/bin/Release/net10.0/${assembly.toLowerCase()}.dll`;
  return `<?xml version="1.0" encoding="utf-8"?>
<TestRun id="1" xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results>
${tests.map(([name, outcome], i) => `    <UnitTestResult executionId="e${i}" testId="t${i}" testName="${name}" computerName="ci" outcome="${outcome}" />`).join('\n')}
  </Results>
  <TestDefinitions>
${tests.map(([name], i) => `    <UnitTest name="${name}" storage="${storage}" id="t${i}"><TestMethod codeBase="${storage}" name="${name}" /></UnitTest>`).join('\n')}
  </TestDefinitions>
  <ResultSummary outcome="Completed">
    <Counters total="${tests.length}" executed="${tests.length}" passed="${tests.length}" failed="0" notExecuted="0" />
  </ResultSummary>
</TestRun>`;
}

const record = (name, { isTestProject = true, assemblyName = name } = {}) =>
  ({ path: path.resolve(`/repo/tests/${name}/${name}.csproj`), isTestProject, assemblyName });

const APP = { path: path.resolve('/repo/src/App/App.csproj'), isTestProject: false, assemblyName: 'App' };
const UNIT = record('App.UnitTests');

test('parses each result with its outcome and assembly, ignoring the counters', () => {
  const results = parseTrx(trx('App.UnitTests', [['App.UnitTests.A.Works', 'Passed'], ['App.UnitTests.A.Later', 'NotExecuted']]));
  assert.deepEqual(results, [
    { name: 'App.UnitTests.A.Works', outcome: 'Passed', assembly: 'app.unittests', message: '', location: null },
    { name: 'App.UnitTests.A.Later', outcome: 'NotExecuted', assembly: 'app.unittests', message: '', location: null },
  ]);
});

test('decodes XML entities in test names, as theory data produces', () => {
  const [result] = parseTrx(trx('App.UnitTests', [['App.UnitTests.A.Adds(left: 1, name: &quot;x&quot;)', 'Passed']]));
  assert.equal(result.name, 'App.UnitTests.A.Adds(left: 1, name: "x")');
});

test('passes when every test in every test project passed', () => {
  const results = parseTrx(trx('App.UnitTests', [['App.UnitTests.A.Works', 'Passed']]));
  assert.deepEqual(evaluate({ records: [APP, UNIT], results }),
    { passed: true, lines: ['All 1 tests in 1 test projects ran and passed.'] });
});

test('a skipped test fails, though dotnet test and the counters call it a pass', () => {
  const results = parseTrx(trx('App.UnitTests', [['App.UnitTests.A.Works', 'Passed'], ['App.UnitTests.A.Later', 'NotExecuted']]));
  const result = evaluate({ records: [APP, UNIT], results });
  assert.equal(result.passed, false);
  assert.equal(result.lines[0], "::error::App.UnitTests.A.Later didn't pass: its outcome was NotExecuted.");
  assert.match(result.lines.at(-1), /Don't skip, ignore or make tests inconclusive/);
});

test('any outcome other than Passed fails', () => {
  for (const outcome of ['Inconclusive', 'Timeout', 'Aborted', 'Pending', 'Warning', 'Failed']) {
    const results = parseTrx(trx('App.UnitTests', [['App.UnitTests.A.X', outcome]]));
    assert.equal(evaluate({ records: [UNIT], results }).passed, false, outcome);
  }
});

test('a test project with no results fails', () => {
  const result = evaluate({ records: [APP, UNIT, record('App.ArchitectureTests')], results: parseTrx(trx('App.UnitTests', [['App.UnitTests.A.X', 'Passed']])) });
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /App\.ArchitectureTests\.csproj::App\.ArchitectureTests ran no tests\./);
});

test('results are matched by assembly name, so a renamed assembly is found', () => {
  const renamed = record('App.UnitTests', { assemblyName: 'Tests.Unit' });
  assert.equal(evaluate({ records: [renamed], results: parseTrx(trx('Tests.Unit', [['X', 'Passed']])) }).passed, true);
  assert.equal(evaluate({ records: [renamed], results: parseTrx(trx('App.UnitTests', [['X', 'Passed']])) }).passed, false);
});

test('a test project with the wrong name fails', () => {
  const misnamed = record('App.Tests');
  const result = evaluate({ records: [misnamed], results: parseTrx(trx('App.Tests', [['X', 'Passed']])) });
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /App\.Tests is a test project, but its name doesn't follow the convention/);
  assert.match(result.lines.at(-1), /must be named \*\.UnitTests/);
});

test('a project named like a test project that is not one fails, since it would never run', () => {
  const result = evaluate({ records: [record('App.IntegrationTests', { isTestProject: false })], results: [] });
  assert.match(result.lines[0], /App\.IntegrationTests is named like a test project, but isn't one/);
});

test('every convention name is accepted', () => {
  const names = ['App.UnitTests', 'App.ArchitectureTests', 'App.IntegrationTests', 'App.UiTests'];
  const results = names.flatMap(name => parseTrx(trx(name, [[`${name}.X`, 'Passed']])));
  assert.equal(evaluate({ records: names.map(name => record(name)), results }).passed, true);
});

test('no records is an error, not a pass', () => {
  assert.equal(evaluate({ records: [], results: [] }).passed, false);
});

// A failed result as VSTest writes it: the assertion message and stack trace inside the result.
function failedTrx({ message, stackTrace }) {
  return trx('App.UnitTests', [['App.UnitTests.A.Works', 'Passed']]).replace('</Results>',
    `    <UnitTestResult executionId="e9" testId="t9" testName="App.UnitTests.A.Adds" computerName="ci" outcome="Failed">
      <Output>
        <ErrorInfo>
          <Message>${message}</Message>
          <StackTrace>${stackTrace}</StackTrace>
        </ErrorInfo>
      </Output>
    </UnitTestResult>
  </Results>`).replace('</TestDefinitions>',
    `    <UnitTest name="App.UnitTests.A.Adds" storage="/repo/tests/App.UnitTests/bin/Release/net10.0/app.unittests.dll" id="t9" />
  </TestDefinitions>`);
}

const FRAMES = [
  '   at App.UnitTests.A.Adds() in /repo/tests/App.UnitTests/ATests.cs:line 12',
  '   at System.RuntimeMethodHandle.InvokeMethod(Object target)',
].join('\n');

test('a failure is annotated at its test line, with the assertion message', () => {
  const results = parseTrx(failedTrx({ message: 'Assert.Equal() Failure: Values differ\nExpected: 2\nActual:   1', stackTrace: FRAMES }), '/repo');
  assert.deepEqual(results.map(r => [r.name, r.outcome]), [['App.UnitTests.A.Works', 'Passed'], ['App.UnitTests.A.Adds', 'Failed']]);
  const failure = results[1];
  assert.equal(failure.message, 'Assert.Equal() Failure: Values differ\nExpected: 2\nActual:   1');
  assert.deepEqual(failure.location, { file: 'tests/App.UnitTests/ATests.cs', line: 12 });

  const { passed, lines } = evaluate({ records: [UNIT], results });
  assert.equal(passed, false);
  assert.equal(lines[0], "::error file=tests/App.UnitTests/ATests.cs,line=12::App.UnitTests.A.Adds didn't pass: its outcome was Failed.%0AAssert.Equal() Failure: Values differ%0AExpected: 2%0AActual:   1");
});

test('a message is decoded, cut to its limit, and kept on one annotation line', () => {
  const long = `&lt;tag&gt; ${'x'.repeat(MESSAGE_LIMIT)}`;
  const [, failure] = parseTrx(failedTrx({ message: long, stackTrace: FRAMES }), '/repo');
  assert.equal(failure.message, `<tag> ${'x'.repeat(MESSAGE_LIMIT - 6)}...`);
  const { lines } = evaluate({ records: [UNIT], results: [failure] });
  assert.equal(lines[0].split('\n').length, 1);
});

test('a failure with no frame in the repo is annotated without a file', () => {
  const outside = '   at Lib.Thing.Run() in /elsewhere/Lib/Thing.cs:line 3\n   at Other.Frame()';
  const [, failure] = parseTrx(failedTrx({ message: 'boom: 100%', stackTrace: outside }), '/repo');
  assert.equal(failure.location, null);
  const { lines } = evaluate({ records: [UNIT], results: [failure] });
  assert.equal(lines[0], "::error::App.UnitTests.A.Adds didn't pass: its outcome was Failed.%0Aboom: 100%25");
});

test('a path that only starts like the repo is not in it', () => {
  const sibling = '   at App.UnitTests.A.Adds() in /repo-other/tests/ATests.cs:line 4';
  const [, failure] = parseTrx(failedTrx({ message: 'm', stackTrace: sibling }), '/repo');
  assert.equal(failure.location, null);
});

test('a failure with no message or stack trace still fails, named by its outcome', () => {
  const results = parseTrx(trx('App.UnitTests', [['App.UnitTests.A.X', 'Failed']]), '/repo');
  assert.deepEqual([results[0].message, results[0].location], ['', null]);
  assert.equal(evaluate({ records: [UNIT], results }).lines[0], "::error::App.UnitTests.A.X didn't pass: its outcome was Failed.");
});

test('a lone carriage return in a message is escaped, so it can\'t start a workflow command', () => {
  for (const stackTrace of [FRAMES, '   at Elsewhere()']) {
    const [, failure] = parseTrx(failedTrx({ message: 'x&#13;::add-mask::y', stackTrace }), '/repo');
    assert.equal(failure.message, 'x\r::add-mask::y', 'the parse yields a real carriage return');
    const [line] = evaluate({ records: [UNIT], results: [failure] }).lines;
    assert.doesNotMatch(line, /\r/);
    assert.match(line, /x%0D::add-mask::y$/);
  }
});

test('a long test name, as a theory\'s arguments make, is cut short', () => {
  const name = `App.UnitTests.A.Adds(text: ${'y'.repeat(NAME_LIMIT)})`;
  const results = parseTrx(trx('App.UnitTests', [[name, 'Failed']]), '/repo');
  const [line] = evaluate({ records: [UNIT], results }).lines;
  assert.equal(line, `::error::${name.slice(0, NAME_LIMIT)}... didn't pass: its outcome was Failed.`);
});

test('character references are decoded once, so an escaped one stays as written', () => {
  // parseTrx trims the message, so the &#XD; sits in the middle here.
  const [, failure] = parseTrx(failedTrx({ message: 'a&#xA;b&#10;c&#XD;d &amp;#xA; &#38;lt; &#x110000; &lt;e&gt;', stackTrace: FRAMES }), '/repo');
  assert.equal(failure.message, 'a\nb\nc\rd &#xA; &lt; &#x110000; <e>');
});
