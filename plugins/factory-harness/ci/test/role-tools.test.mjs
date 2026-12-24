// The guard hook reads only the commands a role may run, and the wrappers Claude Code skips in front of
// them. It doesn't look inside bash -c, env, sudo and the rest, because no allow list names them. A new
// Bash rule here means checking what the guard would miss (docs/hooks.md), then changing this list.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ACTIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../actions');
const BASH_RULES = {
  'holdout-draft': [],
  'holdout-tests': ['Bash(factory build ${{ inputs.test-project }}*)'],
  implement: ['Bash(factory *)', 'Bash(rm *)', 'Bash(git status *)', 'Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)',
    'Bash(git add *)', 'Bash(git rm *)', 'Bash(git commit *)', 'Bash(git checkout * -- *)'],
  review: ['Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)'],
  'spec-agent': [],
};

test('every role may run only the commands the guard was cut down to', () => {
  const found = {};
  for (const role of fs.readdirSync(ACTIONS)) {
    const action = fs.readFileSync(path.join(ACTIONS, role, 'action.yml'), 'utf8');
    // run-agent takes its caller's list.
    if (role === 'run-agent' || !/allowed.tools/i.test(action)) continue;
    // Blank lines too, since parseAllowedTools drops them.
    const block = action.match(/AGENT_ALLOWED_TOOLS: \|\n((?:(?: {10}.*)?\n)+)/)?.[1];
    assert.ok(block, `${role}'s allow list is written in a way this test can't read`);
    found[role] = block.split('\n').map(line => line.trim()).filter(line => line.startsWith('Bash'));
  }
  assert.deepEqual(found, BASH_RULES);
});
