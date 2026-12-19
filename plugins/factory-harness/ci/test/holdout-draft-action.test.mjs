import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_SCENARIOS } from '../holdout-draft.mjs';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

test('the prompt names the files and the limit this script checks', () => {
  const prompt = fs.readFileSync(path.join(ROOT, 'plugins/factory-harness/prompts/holdout-drafter.md'), 'utf8');
  for (const name of ['input.md', 'scenarios.md', 'gaps.md']) assert.ok(prompt.includes(`.factory/run/${name}`), name);
  assert.equal(MAX_SCENARIOS, 5);
  assert.match(prompt, /Write at most five,/);
});

test('the agent has no GitHub token, and only its step and the secret check see the Claude token', () => {
  const steps = fs.readFileSync(path.join(ROOT, 'actions/holdout-draft/action.yml'), 'utf8').split(/\n    - /).slice(1);
  const agent = steps.find(step => step.startsWith('name: Run the holdout drafter'));
  assert.doesNotMatch(agent, /github\.token|GITHUB_TOKEN|GH_TOKEN/);
  assert.match(agent, /AGENT_ALLOWED_TOOLS: \|\n {10}Read\(\.\/\*\*\)\n {10}Edit\(\.\/\.factory\/run\/\*\*\)\n {8}\w/);
  assert.match(steps[0], /persist-credentials: false/);
  assert.deepEqual(steps.filter(step => step.includes('inputs.claude-code-oauth-token')).map(step => step.match(/name: (.+)/)[1]),
    ['Run the holdout drafter', 'Check the draft and open its PR']);
});
