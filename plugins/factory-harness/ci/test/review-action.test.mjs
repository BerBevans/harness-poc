import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ACTION = fs.readFileSync(path.join(ROOT, 'actions/review/action.yml'), 'utf8');
const steps = ACTION.split(/\n    - /).slice(1).map(text => ({ name: (text.match(/^(?:name|uses): (.+)$/m) ?? [])[1], text }));
const step = name => {
  const found = steps.find(s => s.name === name);
  assert.ok(found, `no step "${name}"`);
  return found.text;
};

test('the reviewer can only read the checkout, use read-only git and write its run folder', () => {
  const block = step('Run the reviewer').match(/AGENT_ALLOWED_TOOLS: \|\n((?: {10}.+\n)+)/)[1];
  assert.deepEqual(block.trim().split('\n').map(line => line.trim()),
    ['Read(./**)', 'Edit(./.factory/run/**)', 'Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)']);
});

test('the reviewer runs at the action\'s effort level', () => {
  assert.match(step('Run the reviewer'), /AGENT_EFFORT: \$\{\{ inputs\.effort \}\}\n/);
});

test('every role names its model in full, so a Claude Code upgrade can\'t change it', () => {
  for (const action of ['review', 'implement', 'spec-agent', 'holdout-draft', 'holdout-tests']) {
    const text = fs.readFileSync(path.join(ROOT, `actions/${action}/action.yml`), 'utf8');
    assert.match(text, /\n  model:\n.*\n    default: claude-[a-z]+-\d+-\d+\n/, action);
  }
  for (const workflow of ['implementer', 'spec-agent', 'holdout-draft', 'holdout-tests']) {
    const text = fs.readFileSync(path.join(ROOT, `.github/workflows/${workflow}.yml`), 'utf8');
    assert.match(text, /\n      model: \{ type: string, default: claude-[a-z]+-\d+-\d+ \}\n/, workflow);
  }
});

test('the fixture probe runs the reviewer with the action\'s rules, model and effort level', () => {
  const probe = fs.readFileSync(path.join(ROOT, '.github/workflows/run-agent-check.yml'), 'utf8');
  const job = probe.slice(probe.indexOf('  reviewer-fixtures:'));
  const rules = text => text.match(/^( *)AGENT_ALLOWED_TOOLS: \|\n((?:\1  .+\n)+)/m)[2].trim().split('\n').map(line => line.trim());
  assert.deepEqual(rules(job), rules(step('Run the reviewer')));
  for (const input of ['model', 'effort']) {
    const live = ACTION.match(new RegExp(`\\n  ${input}:\\n.*\\n    default: (\\S+)\\n`))[1];
    assert.match(job, new RegExp(`AGENT_${input.toUpperCase()}: ${live}\\n`), input);
  }
  // Every variable the action gives the findings check, the probe gives it too, in the step or the job.
  const names = [...step('Check and keep the findings').matchAll(/^ {8}([A-Z_]+):/gm)].map(match => match[1]);
  assert.ok(names.includes('HEAD_SHA'), 'the action passes the head');
  for (const name of names) assert.match(job, new RegExp(`(^ +${name}: |echo "${name}=)`, 'm'), name);
});

test('the checkout is the merge commit with history and no credentials, and no step gets a write token', () => {
  const checkout = step('actions/checkout@v7');
  assert.match(checkout, /persist-credentials: false\n\s+fetch-depth: 0/);
  assert.doesNotMatch(checkout, /ref:/, 'no ref, so a pull_request event checks out the merge commit');
  assert.doesNotMatch(ACTION, /create-github-app-token|app-private-key|pull_request_target:/);
  assert.match(step('Decide whether to review'), /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(step('Run the reviewer'), /GITHUB_TOKEN/);
});

test('the agent runs on the first parent\'s instructions, and the findings are checked before they are kept', () => {
  assert.match(step('Run the reviewer'), /FACTORY_BASE_SHA: \$\{\{ steps\.trigger\.outputs\.base-sha \}\}/);
  assert.match(step('Run the reviewer'), /FACTORY_START_SHA: \$\{\{ github\.sha \}\}/, 'the Stop hook builds nothing in a review');
  const names = steps.map(s => s.name);
  assert.ok(names.indexOf('Check and keep the findings') < names.indexOf('actions/upload-artifact@v7'));
  assert.match(step('actions/upload-artifact@v7'), /if: steps\.trigger\.outputs\.run == 'true'\n/, 'skipped when the check fails');
});
