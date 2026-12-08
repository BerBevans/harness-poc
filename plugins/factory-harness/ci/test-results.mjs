// Fails the run unless every test in every test project ran and passed, and every test project
// follows the naming convention. `dotnet test` treats a skipped test as a pass, and the summary
// counters in a TRX file can say nothing was skipped when something was, so this reads each result.
//
// Which projects are test projects comes from the build-settings records, so it's what MSBuild
// says, not a guess from names. Results are matched to projects by assembly name.
//
// Usage: node test-results.mjs <build-settings report folder> <test results folder>

import fs from 'node:fs';
import path from 'node:path';
import { readRecords } from './build-settings-report.mjs';
import { annotation, runIfMain } from './lib/pull-request.mjs';

// The Stop hook runs *.UnitTests and *.ArchitectureTests; CI runs them all.
const TEST_PROJECT_NAME = /\.(UnitTests|ArchitectureTests|IntegrationTests|UiTests)$/;

const RUN_FIX =
  "Every test must run and pass. Don't skip, ignore or make tests inconclusive; fix the test or the " +
  "code instead. If a test can't pass yet, comment on the issue to explain why.";
const NAMING_FIX =
  'Test projects must be named *.UnitTests, *.ArchitectureTests, *.IntegrationTests or *.UiTests, ' +
  'so the Stop hook and CI know when to run them.';

// One pass, so nothing a reference decodes to is decoded again: "&amp;#xA;" and "&#38;lt;" stay as the
// text "&#xA;" and "&lt;". VSTest writes line breaks in messages and theory names as &#xD; and &#xA;.
// An out-of-range number is left as written.
const NAMED = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const codePoint = (text, number) => (number <= 0x10ffff ? String.fromCodePoint(number) : text);
const decode = text => text.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi, (match, name) => {
  if (/^#x/i.test(name)) return codePoint(match, parseInt(name.slice(2), 16));
  if (name.startsWith('#')) return codePoint(match, Number(name.slice(1)));
  return NAMED[name] ?? match;
});

function attributes(tag) {
  return Object.fromEntries([...tag.matchAll(/([\w:]+)="([^"]*)"/g)].map(([, name, value]) => [name, decode(value)]));
}

// The assembly name from a test's storage path: "/repo/bin/Release/net10.0/app.unittests.dll" -> "app.unittests".
const assemblyOf = storage => path.basename(storage.replace(/\\/g, '/')).replace(/\.(dll|exe)$/i, '').toLowerCase();

// A failure's message and a test's name are written by the code under test (a theory's name holds
// its arguments), so both are cut short before they reach an annotation.
export const MESSAGE_LIMIT = 500;
export const NAME_LIMIT = 200;
const cut = (text, limit) => (text.length > limit ? `${text.slice(0, limit)}...` : text);

const elementText = (xml, name) => {
  const match = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return match ? decode(match[1]) : '';
};

// The first stack frame in a file under the repo: "at X.Y() in /repo/tests/A/BTests.cs:line 12".
function failureLocation(stackTrace, repoRoot) {
  const root = `${path.resolve(repoRoot).replace(/\\/g, '/')}/`;
  for (const [, file, line] of stackTrace.matchAll(/ in (.+?):line (\d+)\s*$/gm)) {
    const absolute = file.replace(/\\/g, '/');
    if (absolute.startsWith(root)) return { file: absolute.slice(root.length), line: Number(line) };
  }
  return null;
}

/**
 * Every result in a TRX file, as { name, outcome, assembly, message, location }. A failure's
 * message is its first MESSAGE_LIMIT characters; location is { file, line } from the first stack
 * frame under repoRoot, or null. The summary counters are ignored.
 */
export function parseTrx(xml, repoRoot = process.cwd()) {
  const assemblyById = new Map();
  for (const [tag] of xml.matchAll(/<UnitTest\s[^>]*>/g)) {
    const { id, storage = '' } = attributes(tag);
    assemblyById.set(id, assemblyOf(storage));
  }
  return [...xml.matchAll(/(<UnitTestResult\s[^>]*?)(?:\/>|>([\s\S]*?)<\/UnitTestResult>)/g)].map(([, tag, body = '']) => {
    const { testId, testName = '', outcome = '' } = attributes(tag);
    const message = elementText(body, 'Message').trim();
    return {
      name: testName,
      outcome,
      assembly: assemblyById.get(testId) ?? '',
      message: cut(message, MESSAGE_LIMIT),
      location: failureLocation(elementText(body, 'StackTrace'), repoRoot),
    };
  });
}

/** Every .trx file under the results folder, parsed, with failure locations relative to repoRoot. */
export function readResults(resultsDir, repoRoot = process.cwd()) {
  if (!fs.existsSync(resultsDir)) return [];
  return fs.readdirSync(resultsDir, { recursive: true })
    .filter(name => name.endsWith('.trx'))
    .flatMap(name => parseTrx(fs.readFileSync(path.join(resultsDir, name), 'utf8'), repoRoot));
}

const projectName = record => path.basename(record.path).replace(/\.\w+proj$/i, '');
const relative = record => path.relative(process.cwd(), record.path);

// One annotation per test that didn't pass, at the failing line when the stack trace names one.
function describeFailure(result) {
  const outcome = `${cut(result.name, NAME_LIMIT)} didn't pass: its outcome was ${result.outcome || 'missing'}.`;
  const text = result.message ? `${outcome}\n${result.message}` : outcome;
  return result.location
    ? annotation(result.location.file, text, result.location.line)
    : annotation(null, text);
}

/** Decides the check. Returns { passed, lines }. */
export function evaluate({ records, results }) {
  if (records.length === 0) return { passed: false, lines: ['No build-settings records, so the test projects are unknown.'] };

  const misnamed = records.filter(record => record.isTestProject !== TEST_PROJECT_NAME.test(projectName(record)));
  const testProjects = records.filter(record => record.isTestProject);
  const ranNothing = testProjects.filter(record =>
    !results.some(result => result.assembly === record.assemblyName.toLowerCase()));
  const notPassed = results.filter(result => result.outcome !== 'Passed');

  const lines = [
    ...misnamed.map(record => annotation(relative(record), record.isTestProject
      ? `${projectName(record)} is a test project, but its name doesn't follow the convention.`
      : `${projectName(record)} is named like a test project, but isn't one, so its tests never run.`)),
    ...ranNothing.map(record => annotation(relative(record), `${projectName(record)} ran no tests.`)),
    ...notPassed.map(describeFailure),
  ];
  if (lines.length === 0) {
    return { passed: true, lines: [`All ${results.length} tests in ${testProjects.length} test projects ran and passed.`] };
  }
  if (misnamed.length > 0) lines.push(NAMING_FIX);
  if (ranNothing.length > 0 || notPassed.length > 0) lines.push(RUN_FIX);
  return { passed: false, lines };
}

await runIfMain(import.meta.url, () => {
  const [reportDir, resultsDir] = process.argv.slice(2);
  if (!reportDir || !resultsDir) throw new Error('Usage: test-results.mjs <build-settings report folder> <test results folder>');
  return evaluate({ records: readRecords(reportDir), results: readResults(resultsDir) });
});
