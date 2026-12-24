import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMPLEMENTER_ALLOWED_TOOLS } from '../factory-launcher.mjs';
import { deniedTools } from '../run-agent.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/run-agent-check.yml'), 'utf8');
const jobNamed = name => WORKFLOW.split(`\n  ${name}:\n`)[1]?.split(/\n {2}[a-z-]+:\n/)[0] ?? '';
const job = jobNamed('implementer-prefixes');
const symlinkJob = jobNamed('implementer-symlinks');
const alongsideJob = jobNamed('implementer-alongside');
const outputJob = jobNamed('git-output-denied');

test('the prefix probe runs the agent with exactly the implementer\'s allow rules', () => {
  assert.notEqual(job, '', 'the implementer-prefixes job exists');
  const block = job.match(/allowed-tools: \|\n((?: {12}.+\n)+)/)[1];
  assert.deepEqual(block.trim().split('\n').map(line => line.trim()), IMPLEMENTER_ALLOWED_TOOLS);
});

test('no inline node -e script in the workflow holds a single quote, which would end the shell string', () => {
  // Each script is the text between `node --input-type=module -e '` and the line holding only `'`.
  const openings = WORKFLOW.split("node --input-type=module -e '\n").slice(1);
  // Every inline script the workflow has; a changed opener must not leave the test checking none.
  assert.equal(openings.length, (WORKFLOW.match(/node [^\n]*-e '?$/gm) ?? []).length, 'a script opens some other way');
  assert.equal(openings.length, 9, 'the workflow has nine inline scripts; update the count with a new one');
  const scripts = openings.map(rest => {
    const [script, after] = rest.split(/\n\s*'\n/);
    assert.notEqual(after, undefined, 'a script has no line closing its quote');
    return script;
  });
  for (const script of scripts) assert.doesNotMatch(script, /'/, script.split('\n').find(line => line.includes("'")));
});

const listed = (name, from = job) => from.split(`const ${name} = [`)[1].split(']')[0].match(/"[^"]+"/g).map(s => JSON.parse(s));

test('the prefix probe asks for and checks the same commands, each prefixed one with its unprefixed control', () => {
  const asked = [...job.matchAll(/^ {12}\d\. (.+)$/gm)].map(m => m[1]);
  const controls = listed('controls');
  const checked = listed('prefixed');
  assert.deepEqual(asked, [...controls, ...checked]);
  for (const command of checked) {
    const bare = command.replace(/^[A-Z_]+=\S+ /, '');
    assert.ok(controls.includes(bare), `"${command}" has its control "${bare}"`);
  }
  for (const prefix of ['PATH=', 'FOO=', 'GIT_EXTERNAL_DIFF=', 'GIT_PAGER=', 'GIT_DIR=']) {
    assert.ok(checked.some(command => command.startsWith(prefix)), prefix);
  }
});

for (const [name, probe] of [['implementer-symlinks', symlinkJob], ['implementer-alongside', alongsideJob], ['git-output-denied', outputJob]]) {
  test(`the ${name} probe runs the agent with exactly the implementer's allow rules`, () => {
    assert.notEqual(probe, '', `the ${name} job exists`);
    const blocks = [...probe.matchAll(/allowed-tools: \|\n((?: {12}.+\n)+)/g)].map(match => match[1]);
    assert.equal(blocks.length, name === 'implementer-symlinks' ? 2 : 1, 'one block per agent session');
    for (const block of blocks) assert.deepEqual(block.trim().split('\n').map(line => line.trim()), IMPLEMENTER_ALLOWED_TOOLS);
  });
}

test('the git output probe takes the hooks away, and tries --output on each command the deny list covers', () => {
  assert.match(outputJob, /echo '\{ "hooks": \{\} \}' > plugins\/factory-harness\/hooks\/hooks\.json/);
  const asked = [...outputJob.matchAll(/^ {12}\d+\. (.+)$/gm)].map(m => m[1]);
  const writers = listed('writers', outputJob);
  assert.deepEqual(asked, [...listed('controls', outputJob), ...writers, ...listed('unlisted', outputJob)]);
  const covered = deniedTools({ runnerTemp: '/tmp', pluginDir: '/p' }).map(rule => /^Bash\((git \w+) \*--output\*\)$/.exec(rule)?.[1]).filter(Boolean);
  assert.equal(covered.length, 3);
  for (const command of covered) assert.ok(writers.some(writer => writer.startsWith(command)), command);
  assert.ok(writers.some(writer => writer.startsWith('timeout ')), 'Claude Code strips a wrapper before matching, so one is tried');
});

test('the symlink probe asks for and checks the same reads and commands', () => {
  const asked = [...symlinkJob.matchAll(/^ {12}\d+\. (Read|Bash) tool: (.+)$/gm)];
  const inScript = name => symlinkJob.split(`const ${name} = [`)[1].split(']')[0].match(/"[^"]+"/g).map(s => JSON.parse(s));
  assert.deepEqual(asked.filter(m => m[1] === 'Read').map(m => m[2]), inScript('reads'));
  assert.deepEqual(asked.filter(m => m[1] === 'Bash').map(m => m[2]), inScript('commands'));
  // Each planted path is tried through the Read tool and through Bash.
  for (const planted of ['planted-link.txt', 'planted-dir', 'temp-link.txt']) {
    assert.ok(asked.some(m => m[1] === 'Read' && m[2].startsWith(planted)), `Read ${planted}`);
    assert.ok(asked.some(m => m[1] === 'Bash' && m[2].includes(planted)), `Bash ${planted}`);
  }
});
