import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { parseRequest } from '../dotnet.mjs';
import { ACCEPTABLE, IMPLEMENTER_STOP, LIMIT } from '../pr-size.mjs';
import { PROGRESS_NOTE_PATH, PROGRESS_STATUSES } from '../../hooks/lib/next-step.mjs';

const prompt = fs.readFileSync(new URL('../../prompts/implementer.md', import.meta.url), 'utf8');

// The run files and outcomes the posting step (build order step 6) will read.
test('the prompt names the run files and the three outcomes', () => {
  for (const name of ['input.md', 'outcome.json', 'pr.md', 'comment.md']) assert.ok(prompt.includes(`.factory/run/${name}`), name);
  for (const outcome of ['done', 'blocked', 'too-big']) assert.ok(prompt.includes(`\`${outcome}\``), outcome);
});

test('the progress note is the one the Stop hook accepts', () => {
  assert.ok(prompt.includes(`\`${PROGRESS_NOTE_PATH}\``));
  for (const status of PROGRESS_STATUSES) assert.ok(prompt.includes(`Status: ${status}`), status);
});

test('the size rules match the PR size check', () => {
  assert.ok(prompt.includes(`Above ${ACCEPTABLE} lines, carry on`));
  assert.ok(prompt.includes(`Above ${LIMIT} lines the PR fails`));
  assert.ok(prompt.includes(`At ${IMPLEMENTER_STOP} lines or more, stop`));
  assert.ok(prompt.includes(`your stop is above ${LIMIT} instead of at ${IMPLEMENTER_STOP}`), 'the approved stop');
  assert.ok(prompt.includes(`the change reached your stop (${IMPLEMENTER_STOP} lines, or above ${LIMIT} with the owner's approval)`));
  assert.ok(prompt.includes(`a line on why if it's above ${ACCEPTABLE}`));
});

// Claude Code 2.1.310 has no Grep or Glob tool in these runs, and refuses a command starting with `cd`
// (#133, run 49609668566).
test('the prompt sends searches to grep and find, never to tools the run lacks, and says not to cd', () => {
  assert.ok(prompt.includes('there is no Grep or Glob tool'));
  assert.doesNotMatch(prompt.split('there is no Grep or Glob tool').join(''), /\b(Grep|Glob)\b/);
  assert.ok(prompt.includes('any command that starts with `cd`'));
});

// Two resumed runs on #133 reported done with a spec item skipped: run 49627243051 left a note in the
// spec undone, and run 49631139674 ticked a two-part scenario with a test for one part. #148's run cited
// tests that ran a path without asserting the part, and test classes that "still pass".
test('done covers every part and note, the Scenarios list comes from the current spec part by part, and anything not done isn\'t done', () => {
  assert.ok(prompt.includes('`done`: every scenario and every part of one is built and tested, every note in the spec is acted on'));
  assert.ok(prompt.includes('Build its Scenarios list from the spec as it is now, never from the last description'));
  assert.ok(prompt.includes('one for each part of a scenario that has several'));
  assert.ok(prompt.includes('each naming in backticks the test whose assertions prove that part, as it is named in the test file now, never as the spec or the last description names it. After the colon on each line, put only test names in backticks, and repeat a test\'s name on every line it proves, never "same test". Never name a test class, a file or "the existing tests still pass"'));
  assert.ok(prompt.includes('Before ending `done`, run `factory scenarios` and fix every line it names'));
  assert.ok(prompt.includes('  - <A part of it, when it has several>: <the test whose assertions prove that part>.'));
  assert.ok(prompt.includes('A part with no such test isn\'t done, and nor is a note in the spec you haven\'t acted on.'));
  assert.ok(prompt.includes('Anything not done means the outcome isn\'t `done`'));
});

test('every factory verb the prompt names is one the wrapper takes, apart from lines and scenarios', () => {
  const verbs = [...new Set([...prompt.matchAll(/`factory ([a-z-]+)/g)].map(match => match[1]))].sort();
  assert.deepEqual(verbs, ['build', 'ef-migration', 'format', 'lines', 'scenarios', 'test']);
  assert.doesNotThrow(() => parseRequest(['build']));
  assert.doesNotThrow(() => parseRequest(['test']));
  assert.doesNotThrow(() => parseRequest(['format', 'src/A.cs']));
  assert.doesNotThrow(() => parseRequest(['ef-migration', 'AddHouses']));
});
