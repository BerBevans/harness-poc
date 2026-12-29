// The guard hook reads only the commands a role may run, and the wrappers Claude Code skips in front of
// them. It doesn't look inside bash -c, env, sudo and the rest, because no allow list names them. A new
// Bash rule here means checking what the guard would miss (docs/hooks.md), then changing this list.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ACTIONS = path.join(ROOT, 'actions');
const WORKFLOWS = path.join(ROOT, '.github/workflows');
const BASH_RULES = {
  'holdout-draft': [],
  'holdout-tests': ['Bash(factory build ${{ inputs.test-project }}*)'],
  implement: ['Bash(factory *)', 'Bash(rm *)', 'Bash(git status *)', 'Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)',
    'Bash(git add *)', 'Bash(git rm *)', 'Bash(git commit *)', 'Bash(git checkout * -- *)'],
  review: ['Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)'],
  'spec-agent': [],
};

/** The Bash rules in the one allow list this text gives an agent. */
function bashRules(role, text) {
  const lists = [...text.matchAll(/^( *)AGENT_ALLOWED_TOOLS: \|\n((?:(?:\1  .*)?\n)+)/gm)];
  assert.deepEqual([lists.length, text.split('AGENT_ALLOWED_TOOLS').length - 1], [1, 1], `${role}'s allow list is written in a way this test can't read`);
  // Blank lines too, since parseAllowedTools drops them.
  return lists[0][2].split('\n').map(line => line.trim()).filter(line => line.startsWith('Bash'));
}

test('every role may run only the commands the guard was cut down to', () => {
  const found = {};
  for (const role of fs.readdirSync(ACTIONS)) {
    const action = fs.readFileSync(path.join(ACTIONS, role, 'action.yml'), 'utf8');
    // run-agent takes its caller's list.
    if (role === 'run-agent' || !/allowed.tools/i.test(action)) continue;
    found[role] = bashRules(role, action);
  }
  assert.deepEqual(found, BASH_RULES);
});

test('so may every role that runs in a workflow of its own', () => {
  const found = {};
  for (const file of fs.readdirSync(WORKFLOWS)) {
    const text = fs.readFileSync(path.join(WORKFLOWS, file), 'utf8');
    // The others are this repo's own checks.
    if (/^  workflow_call:/m.test(text) && /allowed.tools/i.test(text)) found[file] = bashRules(file, text);
  }
  const { implement, review, ...rest } = BASH_RULES;
  assert.deepEqual(found, { 'implementer.yml': implement, ...Object.fromEntries(Object.entries(rest).map(([role, rules]) => [`${role}.yml`, rules])) });
});
