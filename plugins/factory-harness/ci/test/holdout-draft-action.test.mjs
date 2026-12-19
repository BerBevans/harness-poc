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

test('the request starts the workflow the docs name, with a token that can\'t read the scenarios', () => {
  const request = fs.readFileSync(path.join(ROOT, 'actions/holdout-request/action.yml'), 'utf8');
  const docs = fs.readFileSync(path.join(ROOT, 'docs/hooks.md'), 'utf8');
  const workflow = request.match(/gh workflow run (\S+)/)[1];
  assert.ok(docs.includes(`Name the workflow \`${workflow}\``), workflow);
  assert.deepEqual(request.match(/permission-.+/g), ['permission-actions: write']);
  for (const input of ['issue', 'automatic']) {
    assert.match(request, new RegExp(`-f ${input}=`));
    assert.match(docs, new RegExp(`^ {6}${input}:$`, 'm'), input);
  }
});

test('the spec action reports the outcome the posting step wrote', () => {
  const spec = fs.readFileSync(path.join(ROOT, 'actions/spec-agent/action.yml'), 'utf8');
  assert.match(spec, /value: \$\{\{ steps\.post\.outputs\.outcome \}\}/);
  assert.match(spec, /- name: Check and post the round\n {6}id: post\n/);
});
