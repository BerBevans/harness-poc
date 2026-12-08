import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FACTORY_IDENTITY } from '../branch-prep.mjs';
import { IMPLEMENTER_ALLOWED_TOOLS } from '../factory-launcher.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ACTION = fs.readFileSync(path.join(ROOT, 'actions/implement/action.yml'), 'utf8');

// The steps in order, each as its text, keyed by name (or `uses` for unnamed ones).
const steps = ACTION.split(/\n    - /).slice(1).map(text => ({ name: (text.match(/^(?:name|uses): (.+)$/m) ?? [])[1], text }));
const step = name => {
  const found = steps.find(s => s.name === name);
  assert.ok(found, `no step "${name}"`);
  return found.text;
};
const envValue = (text, name) => text.match(new RegExp(`^        ${name}: (.+)$`, 'm'))?.[1];

test('the agent gets exactly the implementer\'s allow rules and the workflow\'s git identity', () => {
  const agent = step('Run the implementer');
  const block = agent.match(/AGENT_ALLOWED_TOOLS: \|\n((?: {10}.+\n)+)/)[1];
  assert.deepEqual(block.trim().split('\n').map(line => line.trim()), IMPLEMENTER_ALLOWED_TOOLS);
  for (const who of ['AUTHOR', 'COMMITTER']) {
    assert.equal(envValue(agent, `GIT_${who}_NAME`), FACTORY_IDENTITY.name);
    assert.equal(envValue(agent, `GIT_${who}_EMAIL`), FACTORY_IDENTITY.email);
  }
  assert.match(agent, /PATH="\$RUNNER_TEMP\/factory-bin:\$PATH"/, 'the factory command comes first on the agent\'s PATH');
});

test('the trusted main commit feeds the agent, the factory command, the image and the tests; the start commit feeds the plan', () => {
  for (const name of ['Write the factory command', 'Pull the SDK image', 'Run the implementer', 'Run the tests']) {
    assert.equal(envValue(step(name), 'FACTORY_BASE_SHA'), '${{ steps.prep.outputs.main-sha }}', name);
  }
  assert.equal(envValue(step('Check the run and plan what to post'), 'FACTORY_BASE_SHA'), '${{ steps.prep.outputs.base-sha }}');
});

test('the checkout has full history and no credentials, and the token is created only after the agent and the checks', () => {
  assert.match(step('actions/checkout@v7'), /persist-credentials: false\n\s+fetch-depth: 0/);
  const order = steps.map(s => s.name);
  const at = name => order.indexOf(name);
  assert.deepEqual(order, [
    'actions/checkout@v7', 'Decide whether to start a run', 'Prepare the branch', 'Write the factory command',
    'Pull the SDK image', 'Record the checkout\'s git state', 'Run the implementer', 'Check what the agent left',
    'Run the tests', 'Check what the test run left', 'Check the run and plan what to post',
    'Create the implementer App\'s token', 'Post the run',
  ]);
  assert.ok(at('Create the implementer App\'s token') > at('Check the run and plan what to post'));
  assert.match(step('Create the implementer App\'s token'), /permission-contents: write\n\s+permission-pull-requests: write\n\s+permission-issues: write/);
  for (const name of ['Run the implementer', 'Check the run and plan what to post', 'Run the tests']) {
    assert.doesNotMatch(step(name), /token\.outputs|github\.token|app-private-key/, name);
  }
});

test('the checks between the agent and the plan stop the run, and posting runs whatever happened', () => {
  for (const name of ['Check what the agent left', 'Check what the test run left']) {
    assert.doesNotMatch(step(name), /continue-on-error/, `${name} must fail the run`);
  }
  for (const name of ['Run the implementer', 'Run the tests']) assert.match(step(name), /continue-on-error: true/, name);
  // Implicit success(): a failed check skips every step that runs host git on the checkout.
  // The agent's too: the token gate reads "the snapshot didn't succeed" as "the agent never ran".
  for (const name of ['Run the implementer', 'Run the tests', 'Check the run and plan what to post']) {
    assert.equal(step(name).match(/^      if: (.+)$/m)?.[1], 'steps.prep.outputs.prepared == \'true\'', name);
  }
  // The checks run even after a cancel, whenever the snapshot was taken.
  for (const name of ['Check what the agent left', 'Check what the test run left']) {
    assert.equal(step(name).match(/^      if: (.+)$/m)?.[1], 'always() && steps.state.outcome == \'success\'', name);
  }
  // The token only when the agent never ran, or both checks passed; posting only with the token.
  assert.equal(step('Create the implementer App\'s token').match(/^      if: (.+)$/m)?.[1],
    'always() && steps.trigger.outputs.run == \'true\' && (steps.state.outcome != \'success\' || ' +
    '(steps.verify-agent.outcome == \'success\' && steps.verify-tests.outcome == \'success\'))');
  assert.match(step('Check what the agent left'), /^      id: verify-agent$/m);
  assert.match(step('Check what the test run left'), /^      id: verify-tests$/m);
  assert.match(step('Record the checkout\'s git state'), /^      id: state$/m);
  assert.equal(step('Post the run').match(/^      if: (.+)$/m)?.[1], 'always() && steps.token.outcome == \'success\'');
  const post = step('Post the run');
  // A stopped preparation's plan is the only one that skips the plan step; without this, a skipped
  // plan step's outcome would hide the conflict or no-spec comment behind the generic one.
  assert.equal(envValue(post, 'PLAN_OUTCOME'), '${{ steps.prep.outputs.prepared == \'false\' && steps.prep.outcome || steps.plan.outcome }}');
  assert.match(step('Prepare the branch'), /branch-prep\.mjs" "\$RUNNER_TEMP\/implement\/prep-plan\.json"/);
  assert.match(post, /PLAN_FILE="\$RUNNER_TEMP\/implement\/prep-plan\.json"/);
  // The post step has no default kind: the fix loop counts its cap from kind=fix markers.
  assert.equal(envValue(post, 'FACTORY_RUN_KIND'), 'implement');
});

test('the model and turn cap default to the design\'s Sonnet and 60', () => {
  assert.match(ACTION, /  model:\n    description: .+\n    default: sonnet\n/);
  assert.match(ACTION, /  max-turns:\n    description: .+\n    default: '60'\n/);
});

test('every script the action runs exists', () => {
  const scripts = [...ACTION.matchAll(/plugins\/factory-harness\/ci\/([a-z-]+\.mjs)|\$plugin\/ci\/([a-z-]+\.mjs)/g)].map(m => m[1] ?? m[2]);
  assert.ok(scripts.length >= 9);
  for (const script of scripts) assert.ok(fs.existsSync(path.join(ROOT, 'plugins/factory-harness/ci', script)), script);
});
