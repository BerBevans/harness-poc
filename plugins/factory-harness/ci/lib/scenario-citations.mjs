// Checks that every line of a PR description's Scenarios list cites a test that exists. The implementer
// writes the list; a test it names may have been renamed, or be a class, a file or no test at all.
// This proves only that each cited name is a test method; whether its assertions prove the part is the
// reviewer's check.
//
// A line reads "- <scenario or part>: <tests>", the tests in backticks. Every backticked name after the
// first ": " that looks like an identifier must be an xUnit test method ([Fact] or [Theory]); a dotted
// name is checked by its last segment. Other backticked text there (a path, a status code) is ignored.
// Known misses: other attribute spellings ([Xunit.Fact], [SkippableFact]), which fail closed, and a
// signature split across lines, which may credit the next method within the lines read instead.
// A line with more deeply indented lines under it introduces a scenario's parts, so needn't cite a test.

import { git } from '../pr-lines.mjs';

const TEST_ATTRIBUTE = /^\s*\[(?:Fact|Theory)\b/;
const TEST_METHOD = /\b(?:void|Task|ValueTask)\s+(\w+)\s*\(/;
const NAME = /^[A-Za-z_][\w.]*$/;
// Lines read after each attribute: room for its data rows ([InlineData], [MemberData]) and other attributes.
const LINES_AFTER = 40;

/**
 * The names of the test methods in the repo's C# files: at `rev`, or in the worktree, untracked files
 * included, when `rev` is left out. A failed search gives no names, so every citation then fails.
 */
export function testMethodNames(repo, rev) {
  let output = '';
  try {
    output = git(repo, ['grep', '-h', '--no-line-number', '--no-color', '-A', String(LINES_AFTER), ...(rev ? [] : ['--untracked']), '-E', '-e', '^\\s*\\[(Fact|Theory)\\b', ...(rev ? [rev] : []), '--', '*.cs']);
  } catch {
    // git grep exits 1 when nothing matches.
  }
  const names = new Set();
  let pending = false;
  for (const line of output.split('\n')) {
    if (line === '--') pending = false;
    else if (TEST_ATTRIBUTE.test(line)) {
      // A test written on one line carries its signature with its attribute.
      const method = TEST_METHOD.exec(line);
      if (method) names.add(method[1]);
      pending = !method;
    } else if (pending) {
      const method = TEST_METHOD.exec(line);
      if (method) {
        names.add(method[1]);
        pending = false;
      }
    }
  }
  return names;
}

/** The problems with the Scenarios list's citations, each naming the line by number; empty when there are none. */
export function citationProblems(prBody, testNames) {
  const section = /^## Scenarios[ \t]*$([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(prBody);
  const lines = (section?.[1] ?? '').split('\n').filter(line => /^\s*[-*] /.test(line));
  if (lines.length === 0) return ['the Scenarios list has no lines'];
  const problems = [];
  const indent = line => /^\s*/.exec(line)[0].length;
  lines.forEach((line, index) => {
    const at = line.indexOf(': ');
    const cited = at < 0 ? [] : [...line.slice(at + 2).matchAll(/`([^`\n]+)`/g)].map(match => match[1]).filter(name => NAME.test(name));
    const hasParts = index + 1 < lines.length && indent(lines[index + 1]) > indent(line);
    if (cited.length === 0 && !hasParts) problems.push(`Scenarios line ${index + 1} cites no test`);
    for (const name of cited) {
      if (!testNames.has(name.split('.').pop())) problems.push(`\`${name}\` on Scenarios line ${index + 1} isn't a test method`);
    }
  });
  return problems;
}
