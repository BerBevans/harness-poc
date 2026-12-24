import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AREAS, NO_FINDINGS, readReview, readWorking, run, SEVERITIES } from '../review-post.mjs';

const prompt = fs.readFileSync(new URL('../../prompts/reviewer.md', import.meta.url), 'utf8');

function runFolder(review, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-post-'));
  fs.writeFileSync(path.join(dir, 'input.md'), '# Review');
  if (review !== undefined) fs.writeFileSync(path.join(dir, 'review.md'), review);
  for (const [name, text] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

const FINDINGS = [
  '1. [blocking, tests] tests/HouseTests.cs:42 - The assertion now accepts any house.',
  '   Restore the exact name.',
  '2. [nit, readability] Rename Do to FindMember.',
].join('\n');

test('numbered findings with a severity and an area are kept and counted', () => {
  assert.deepEqual(readReview(runFolder(FINDINGS), []), { review: FINDINGS, counts: { blocking: 1, 'should-fix': 0, nit: 1 } });
  assert.deepEqual(readReview(runFolder(`${NO_FINDINGS}\n`), []), { review: NO_FINDINGS, counts: { blocking: 0, 'should-fix': 0, nit: 0 } });
});

test('findings that are missing, malformed, mixed with no findings or hold a secret are refused', () => {
  const cases = [
    [runFolder(undefined), /didn't write review.md/],
    [runFolder(FINDINGS, { 'notes.md': 'x' }), /files it shouldn't have/],
    [runFolder(''), /empty/],
    [runFolder('1. [major, tests] Too loose.'), /finding 1 doesn't start with a severity/],
    [runFolder('1. [nit, readability] Fine.\n2. Missing brackets.'), /finding 2 doesn't start/],
    [runFolder('Looks good to me.'), /no numbered findings and isn't "No findings."/],
    [runFolder(`${FINDINGS}\n${NO_FINDINGS}`), /neither a finding nor indented/],
    [runFolder(`Here is my review.\n\n${FINDINGS}`), /neither a finding nor indented/],
    [runFolder(`${FINDINGS}\n\nOverall the change looks good.`), /neither a finding nor indented/],
    [runFolder('1. [blocking, security] Leaked token-value-12345.'), /held a secret value/],
  ];
  for (const [dir, problem] of cases) assert.match(readReview(dir, ['token-value-12345']).problem, problem);
});

test('findings are never read through a link', () => {
  const outside = runFolder(FINDINGS);
  const linkedFile = runFolder(undefined);
  fs.symlinkSync(path.join(outside, 'review.md'), path.join(linkedFile, 'review.md'));
  assert.match(readReview(linkedFile, []).problem, /isn't a plain file/);
  const linkedFolder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'review-post-')), 'run');
  fs.symlinkSync(outside, linkedFolder);
  assert.match(readReview(linkedFolder, []).problem, /run folder is a link/);
});

test('kept findings go to the summary and the artifact; a failed run keeps nothing and fails', async () => {
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-artifact-'));
  const summaryFile = path.join(artifactDir, 'summary.md');
  const env = { PR_NUMBER: '7', ISSUE_NUMBER: '4', GITHUB_SHA: 'merge-sha', HEAD_SHA: 'head-sha', BASE_SHA: 'base-sha', GITHUB_STEP_SUMMARY: summaryFile };
  const kept = await run({ dir: runFolder(FINDINGS, { 'working.md': 'Coverage' }), artifactDir: path.join(artifactDir, 'out'), env: { ...env, AGENT_OUTCOME: 'success' } });
  assert.deepEqual(kept, { passed: true, lines: ['The reviewer made 2 findings: 1 blocking, 0 should-fix, 1 nit.'] });
  assert.equal(fs.readFileSync(path.join(artifactDir, 'out/review.md'), 'utf8'), `${FINDINGS}\n`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(artifactDir, 'out/review.json'), 'utf8')),
    { pr: 7, issue: 4, headSha: 'head-sha', baseSha: 'base-sha', mergeSha: 'merge-sha', counts: { blocking: 1, 'should-fix': 0, nit: 1 } });
  assert.match(fs.readFileSync(summaryFile, 'utf8'), /^## Reviewer's findings on PR #7 \(issue #4\) at merge-sha\n\n1\. \[blocking/);

  const failed = await run({ dir: runFolder(FINDINGS), artifactDir: path.join(artifactDir, 'none'), env: { ...env, AGENT_OUTCOME: 'failure' } });
  assert.equal(failed.passed, false);
  assert.match(failed.lines[0], /^::error::The review didn't finish: the agent run failed/);
  assert.equal(fs.existsSync(path.join(artifactDir, 'none')), false);
  assert.match(fs.readFileSync(summaryFile, 'utf8'), /The review didn't finish: the agent run failed or reached its turn cap\.\n$/);
  await run({ dir: runFolder(FINDINGS), artifactDir: path.join(artifactDir, 'none'), env: { ...env, AGENT_OUTCOME: 'failure', TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: 'house-todo-list/issue-4/49627243051-1-reviewer.jsonl.gz' } });
  assert.match(fs.readFileSync(summaryFile, 'utf8'), /turn cap\. The run's transcript should be kept as `house-todo-list\/issue-4\/49627243051-1-reviewer\.jsonl\.gz`; the job that keeps it says if it wasn't\.\n$/);
  await assert.rejects(run({ dir: artifactDir, artifactDir, env: { ...env, PR_NUMBER: '' } }), /PR_NUMBER must be a number/);
  await assert.rejects(run({ dir: artifactDir, artifactDir, env: { ...env, HEAD_SHA: '' } }), /HEAD_SHA is missing/);
});

test('the reviewer\'s working is kept beside the findings, and bad working never costs the findings', async () => {
  const env = { AGENT_OUTCOME: 'success', PR_NUMBER: '7', ISSUE_NUMBER: '4', GITHUB_SHA: 'm', HEAD_SHA: 'h', BASE_SHA: 'b', SECRET_VALUES: 'token-value-12345' };
  const keep = async extra => {
    const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-working-'));
    const result = await run({ dir: runFolder(FINDINGS, extra), artifactDir, env });
    assert.equal(result.passed, true);
    assert.equal(fs.readFileSync(path.join(artifactDir, 'review.md'), 'utf8'), `${FINDINGS}\n`);
    return { lines: result.lines, files: fs.readdirSync(artifactDir).sort() };
  };

  const good = await keep({ 'working.md': 'Coverage\n' });
  assert.deepEqual(good.files, ['review.json', 'review.md', 'working.md']);
  for (const [extra, problem] of [
    [{}, /working wasn't kept: it wrote none/],
    [{ 'working.md': ' ' }, /empty/],
    [{ 'working.md': 'x'.repeat(60001) }, /over 60000 characters/],
    [{ 'working.md': 'Saw token-value-12345.' }, /held a secret value/],
  ]) {
    const { lines, files } = await keep(extra);
    assert.match(lines[0], problem);
    assert.deepEqual(files, ['review.json', 'review.md']);
  }
});

test('the reviewer\'s working is never read through a link', () => {
  const dir = runFolder(FINDINGS);
  fs.symlinkSync(path.join(runFolder(FINDINGS), 'review.md'), path.join(dir, 'working.md'));
  assert.match(readWorking(dir, []).problem, /isn't a plain file/);
});

test('the prompt asks for the working before the findings', () => {
  const working = prompt.indexOf('write `.factory/run/working.md`');
  assert.ok(working > 0 && working < prompt.indexOf('Then write `.factory/run/review.md`'));
});

test('the prompt names the output file, every severity and area, and the no-findings line', () => {
  assert.ok(prompt.includes('`.factory/run/review.md`'));
  for (const word of [...SEVERITIES, ...AREAS]) assert.ok(prompt.includes(`\`${word}\``), word);
  assert.ok(prompt.includes(`write exactly \`${NO_FINDINGS}\``));
  assert.ok(prompt.includes('`[blocking, security]`'), 'the finding for an instruction planted in the PR');
  assert.ok(prompt.includes('`git diff HEAD^1 HEAD`'));
});

// The reviewer missed #137's untested signed-out POST /lists, the second part of a two-part scenario.
test('the prompt has every part of a scenario proved by a test that asserts it', () => {
  assert.ok(prompt.includes('and each part of one that has several'));
  assert.ok(prompt.includes('A test that runs the path without asserting what the part claims, or that passes whatever the code does, proves nothing.'));
  assert.ok(prompt.includes('A scenario or part with no such test is a `should-fix` in the `tests` area.'));
});
