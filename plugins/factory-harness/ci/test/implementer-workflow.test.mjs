import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FACTORY_IDENTITY } from '../branch-prep.mjs';
import { IMPLEMENTER_ALLOWED_TOOLS } from '../factory-launcher.mjs';
import { FIX_JOB_NAMES } from '../fix-trigger.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/implementer.yml'), 'utf8');

// Each job's text by its id, comments left out, with the steps shared through anchors written in.
const code = WORKFLOW.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
const shared = Object.fromEntries([...code.matchAll(/^      - &(\w+)\n([\s\S]*?)(?=\n      - |\n\n)/gm)].map(m => [m[1], m[2]]));
const jobs = Object.fromEntries(code.slice(code.indexOf('\njobs:\n') + 7).split(/^(?=  [a-z-]+:$)/m)
  .map(text => [text.match(/^  ([a-z-]+):/)[1], text.replace(/^      - \*(\w+)$/gm, (_, name) => `      - ${shared[name].trim()}`)]));
const steps = job => jobs[job].split(/\n      - /).slice(1);
const step = (job, name) => {
  const found = steps(job).find(text => text.includes(`name: ${name}\n`));
  assert.ok(found, `no step "${name}" in ${job}`);
  return found;
};
const env = (text, name) => text.match(new RegExp(`^          ${name}: (.+)$`, 'm'))?.[1];
const condition = text => text.match(/^ +if: (.+)$/m)?.[1];
const unique = (text, pattern) => [...new Set([...text.matchAll(pattern)].map(m => m[1]))].sort();

test('each job holds only its own keys, and the agent\'s has none that can store, push or post', () => {
  const keys = Object.fromEntries(Object.entries(jobs).map(([name, text]) => [name, unique(text, /secrets\.([\w-]+)/g)]));
  assert.deepEqual(keys, {
    prepare: [],
    agent: ['claude-code-oauth-token', 'otel-headers'],
    post: ['app-private-key'],
    'keep-transcript': ['r2-access-key-id', 'r2-bucket', 'r2-endpoint', 'r2-secret-access-key', 'transcript-private-key'],
  });
  // Another way to write a secret or a token would get past the list above.
  assert.doesNotMatch(code, /secrets\s*\[|toJSON\(\s*(secrets|github|needs)|secrets:\s*inherit/i);
  for (const job of ['agent', 'post']) assert.doesNotMatch(jobs[job], /github\.token|github\s*\[/, job);
  assert.doesNotMatch(jobs.agent, /create-github-app-token|app-client-id/);
});

test('only keep-transcript has a job token that can write, and only to delete the artifact', () => {
  assert.match(code, /^permissions: \{\}$/m);
  const granted = Object.fromEntries(Object.entries(jobs).map(([name, text]) => [name, text.match(/^    permissions:\n((?: {6}.+\n)+)/m)[1].trim().split(/\n\s+/).map(line => line.replace(/ #.*/, ''))]));
  assert.deepEqual(granted, {
    prepare: ['actions: read', 'checks: read', 'contents: read', 'issues: read', 'pull-requests: read'],
    agent: ['contents: read'],
    post: ['contents: read'],
    'keep-transcript': ['actions: write', 'contents: read'],
  });
  for (const name of Object.keys(jobs)) {
    for (const checkout of steps(name).filter(text => text.includes('actions/checkout@'))) assert.match(checkout, /persist-credentials: false/, name);
  }
});

test('post takes only answers from the agent\'s job, and what it checks them against from prepare', () => {
  assert.deepEqual(unique(jobs.post, /needs\.agent\.([\w.-]+)/g),
    ['outputs.agent', 'outputs.tests', 'outputs.transcript-kept', 'outputs.transcript-key', 'outputs.uncommitted', 'outputs.withheld']);
  const plan = step('post', 'Check the work and plan what to post');
  assert.equal(env(plan, 'FACTORY_BASE_SHA'), '${{ needs.prepare.outputs.base-sha }}');
  for (const text of [plan, step('post', 'Post the run')]) {
    assert.equal(env(text, 'FACTORY_ISSUE'), '${{ needs.prepare.outputs.issue }}');
    assert.equal(env(text, 'FACTORY_RUN_KIND'), '${{ inputs.mode }}');
  }
  assert.equal(env(step('post', 'Post the run'), 'PLAN_OUTCOME'), '${{ steps.plan.outcome }}');
  assert.equal(env(plan, 'STOPPED_PLAN'), '${{ needs.prepare.outputs.stopped }}');
  // No branch or bundle is checked out next to the key.
  assert.equal(steps('post').filter(text => text.includes('actions/checkout@')).length, 1);
});

test('post runs however the agent\'s job ended, and a failed download or plan still reaches the comment', () => {
  assert.equal(condition(jobs.post), 'always() && needs.prepare.outputs.run == \'true\' && needs.prepare.outputs.fix-input != \'failure\'');
  for (const name of ['Fetch the work', 'Check the work and plan what to post']) assert.match(step('post', name), /continue-on-error: true/, name);
  assert.match(jobs.agent, /withheld: \$\{\{ steps\.give\.outputs\.withheld == 'secret' && 'secret' \|\| steps\.handover\.outcome == 'success' && steps\.give\.outputs\.withheld \|\| 'lost' \}\}/);
  assert.equal(condition(step('agent', 'Hand the work over')), 'steps.give.outputs.withheld != \'secret\'');
});

test('nothing is handed over unless both checks on what was left behind passed', () => {
  const order = steps('agent').map(text => text.match(/name: (.+)/)[1]);
  assert.deepEqual(order.slice(order.indexOf('Record the checkout\'s git state')), [
    'Record the checkout\'s git state', 'Run the implementer', 'Encrypt the transcript', 'Hand the encrypted transcript over', 'Warn that the transcript is lost',
    'Check what the agent left', 'Run the tests', 'Check what the test run left', 'Pack the work', 'Hand the work over']);
  // With no condition of its own, a step runs only if everything before it passed.
  for (const name of ['Check what the agent left', 'Run the tests', 'Check what the test run left', 'Pack the work']) assert.equal(condition(step('agent', name)), undefined, name);
  for (const name of ['Check what the agent left', 'Check what the test run left', 'Pack the work']) assert.doesNotMatch(step('agent', name), /continue-on-error/, name);
  for (const name of ['Run the implementer', 'Run the tests']) assert.match(step('agent', name), /continue-on-error: true/, name);
});

test('main\'s commit feeds the tools and the tests; the starting commit feeds the handovers', () => {
  const sha = Object.fromEntries(steps('agent').filter(text => text.includes('FACTORY_BASE_SHA')).map(text => [text.match(/name: (.+)/)[1], env(text, 'FACTORY_BASE_SHA')]));
  const [main, base] = ['${{ needs.prepare.outputs.main-sha }}', '${{ needs.prepare.outputs.base-sha }}'];
  assert.deepEqual(sha, {
    'Check out the branch': base, 'Write the factory command': main, 'Pull the SDK image': main, 'Run the implementer': main, 'Run the tests': main, 'Pack the work': base,
  });
});

test('the agent gets exactly the implementer\'s allow rules and the workflow\'s git identity', () => {
  const agent = step('agent', 'Run the implementer');
  const block = agent.match(/AGENT_ALLOWED_TOOLS: \|\n((?: {12}.+\n)+)/)[1];
  assert.deepEqual(block.trim().split('\n').map(line => line.trim()), IMPLEMENTER_ALLOWED_TOOLS);
  for (const who of ['AUTHOR', 'COMMITTER']) {
    assert.equal(env(agent, `GIT_${who}_NAME`), FACTORY_IDENTITY.name);
    assert.equal(env(agent, `GIT_${who}_EMAIL`), FACTORY_IDENTITY.email);
  }
  assert.match(agent, /PATH="\$RUNNER_TEMP\/factory-bin:\$PATH"/, 'the factory command comes first on the agent\'s PATH');
});

test('the harness is this workflow\'s own commit, and leaves the workspace before the agent starts', () => {
  for (const name of Object.keys(jobs)) assert.match(step(name, 'Fetch the harness'), /repository: \$\{\{ job\.workflow_repository \}\}\n\s+ref: \$\{\{ job\.workflow_sha \}\}/, name);
  assert.match(steps('agent')[1], /mv harness "\$folder"/);
  const scripts = unique(code, /\$HARNESS\/((?:ci|prompts)\/[\w-]+\.\w+)/g);
  assert.ok(scripts.length >= 11, scripts.join());
  for (const script of scripts) assert.ok(fs.existsSync(path.join(ROOT, 'plugins/factory-harness', script)), script);
});

test('the fix loop counts the agent\'s job, and re-running it alone can\'t start another fix', () => {
  assert.ok(FIX_JOB_NAMES.includes('Fix / agent'));
  assert.doesNotMatch(jobs.agent, /^    name:/m, 'a name would replace the id in "Fix / agent"');
  assert.equal(condition(jobs.agent), 'needs.prepare.outputs.prepared == \'true\' && (inputs.mode != \'fix\' || github.run_attempt == 1)');
});
