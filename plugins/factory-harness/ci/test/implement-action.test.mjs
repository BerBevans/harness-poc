import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FACTORY_IDENTITY } from '../branch-prep.mjs';
import { IMPLEMENTER_ALLOWED_TOOLS } from '../factory-launcher.mjs';
import { FIX_JOB_NAME } from '../fix-trigger.mjs';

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
    'actions/checkout@v7', 'Decide whether to start a run', 'Prepare the branch', 'Add the failing checks to the input', 'Write the factory command',
    'Pull the SDK image', 'Record the checkout\'s git state', 'Run the implementer', 'Encrypt the transcript', 'Hand the encrypted transcript over', 'Warn that the transcript is lost', 'Check what the agent left',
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
    'always() && steps.trigger.outputs.run == \'true\' && steps.fix-input.outcome != \'failure\' && (steps.state.outcome != \'success\' || ' +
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
  // Neither step has a default kind: the marker says which mode ran, and a fix run that changed nothing gets its own note.
  assert.equal(envValue(post, 'FACTORY_RUN_KIND'), '${{ inputs.mode }}');
  assert.equal(envValue(step('Check the run and plan what to post'), 'FACTORY_RUN_KIND'), '${{ inputs.mode }}');
});

test('the model and turn cap default to the design\'s Sonnet, named in full, and 60', () => {
  assert.match(ACTION, /  model:\n    description: .+\n    default: claude-sonnet-5-6\n/);
  assert.match(ACTION, /  max-turns:\n    description: .+\n    default: '60'\n/);
});

test('every script the action runs exists', () => {
  const scripts = [...ACTION.matchAll(/plugins\/factory-harness\/ci\/([a-z-]+\.mjs)|\$plugin\/ci\/([a-z-]+\.mjs)/g)].map(m => m[1] ?? m[2]);
  assert.ok(scripts.length >= 9);
  for (const script of scripts) assert.ok(fs.existsSync(path.join(ROOT, 'plugins/factory-harness/ci', script)), script);
});

test('mode fix rechecks the issue in place of the ready trigger, and only a known mode runs', () => {
  assert.match(ACTION, /^  mode:\n    description: .+\n    default: implement$/m);
  const decide = step('Decide whether to start a run');
  assert.match(decide, /implement\) node "\$ci\/factory-trigger\.mjs" implement /);
  assert.match(decide, /fix\) node "\$ci\/fix-trigger\.mjs" recheck ;;/);
  assert.match(decide, /\*\) echo "::error::mode must be implement or fix/);
  assert.equal(envValue(decide, 'FIX_HEAD'), '${{ inputs.fix-head }}');
  assert.equal(envValue(decide, 'BUILD_RUN_ID'), '${{ inputs.build-run-id }}');
  assert.equal(envValue(decide, 'BUILD_RUN_ATTEMPT'), '${{ inputs.build-run-attempt }}');
  assert.equal(envValue(step('Prepare the branch'), 'FACTORY_SIZE_APPROVED'), '${{ steps.trigger.outputs.size-approved }}', 'both modes give the size approval');
});

test('a fix run adds the failed attempt\'s failures to the input the preparation just wrote, before the agent', () => {
  const add = step('Add the failing checks to the input');
  assert.equal(add.match(/^      if: (.+)$/m)?.[1], 'inputs.mode == \'fix\' && steps.prep.outputs.prepared == \'true\'');
  assert.equal(envValue(add, 'BUILD_RUN_ID'), '${{ inputs.build-run-id }}');
  assert.equal(envValue(add, 'BUILD_RUN_ATTEMPT'), '${{ inputs.build-run-attempt }}');
  assert.match(add, /fix-input\.mjs" "\$RUNNER_TEMP\/fix\/failures\.md"\n/);
  assert.match(add, /cat "\$RUNNER_TEMP\/fix\/failures\.md" >> "\$GITHUB_WORKSPACE\/\.factory\/run\/input\.md"/);
  assert.doesNotMatch(add, /continue-on-error/, 'a fix run without its input mustn\'t reach the agent');
  const order = steps.map(s => s.name);
  assert.ok(order.indexOf('Add the failing checks to the input') < order.indexOf('Record the checkout\'s git state'));
});

test('the fix trigger action passes the script exactly the settings it reads', () => {
  const fixAction = fs.readFileSync(path.join(ROOT, 'actions/fix-trigger/action.yml'), 'utf8');
  assert.match(fixAction, /run: node "\$GITHUB_ACTION_PATH\/\.\.\/\.\.\/plugins\/factory-harness\/ci\/fix-trigger\.mjs"$/m);
  for (const [name, value] of [['OWNER_USER_IDS', 'inputs.owner-user-ids'], ['IMPLEMENTER_APP_SLUG', 'inputs.implementer-app-slug'], ['FACTORY_FIX_LOOP', 'inputs.loop'], ['FIX_JOBS', 'inputs.fix-jobs'], ['GITHUB_TOKEN', 'github.token']]) {
    assert.match(fixAction, new RegExp(`^        ${name}: \\$\\{\\{ ${value.replace(/\./g, '\\.')} \\}\\}$`, 'm'), name);
  }
  for (const output of ['run', 'issue', 'pr', 'head']) assert.match(fixAction, new RegExp(`value: \\$\\{\\{ steps\\.decide\\.outputs\\.${output} \\}\\}`), output);
});

test('the documented fix workflow has the exact forms the trigger counts by', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs/hooks.md'), 'utf8');
  const example = docs.slice(docs.indexOf('## The fix loop')).match(/```yaml\n([\s\S]*?)```/)[1];
  const line = text => assert.ok(example.split('\n').includes(text), text);
  line('run-name: Fix ${{ github.event.workflow_run.head_branch }} at ${{ github.event.workflow_run.head_sha }}');
  line('    workflows: [Build]');
  line('    types: [completed]');
  line('  group: fix-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}');
  line(`    name: ${FIX_JOB_NAME}`);
  line('    if: needs.decide.outputs.run == \'true\'');
  line('      group: implement-${{ needs.decide.outputs.issue }}');
  line('          mode: fix');
  line('          build-run-attempt: ${{ github.event.workflow_run.run_attempt }}');
  for (const permission of ['actions', 'checks', 'issues', 'pull-requests']) line(`  ${permission}: read`);
  assert.doesNotMatch(example, /^  group: implement-/m, 'the whole run never holds the implementer\'s group');
  const notice = example.slice(example.indexOf('\n  notice:\n'));
  assert.ok(notice.length < example.length, 'the example has a notice job');
  assert.match(notice, /^    name: Notice$/m);
  assert.match(notice, /^    if: needs\.decide\.outputs\.notify == 'true'$/m);
  assert.doesNotMatch(notice, /concurrency|name: Fix$/m, 'the notice job neither waits for the implementer nor counts as an attempt');
  line('      notify: ${{ steps.decide.outputs.notify }}');
  line('      notice: ${{ steps.decide.outputs.notice }}');
});

test('the fix-notice action posts with an issues-only App token, from its own inputs', () => {
  const action = fs.readFileSync(path.join(ROOT, 'actions/fix-notice/action.yml'), 'utf8');
  const token = action.slice(action.indexOf('create-github-app-token'), action.indexOf('- name: Post the notice'));
  assert.deepEqual(token.match(/permission-[a-z-]+: \w+/g), ['permission-issues: write']);
  for (const [name, value] of [['FIX_ISSUE', 'inputs.issue'], ['FIX_HEAD', 'inputs.head'], ['FIX_NOTICE', 'inputs.notice'],
    ['BUILD_RUN_ID', 'inputs.build-run-id'], ['BUILD_RUN_ATTEMPT', 'inputs.build-run-attempt'], ['GITHUB_TOKEN', 'steps.token.outputs.token']]) {
    assert.match(action, new RegExp(`^        ${name}: \\$\\{\\{ ${value.replace(/\./g, '\\.')} \\}\\}$`, 'm'), name);
  }
  assert.match(action, /fix-notice\.mjs/);
  const trigger = fs.readFileSync(path.join(ROOT, 'actions/fix-trigger/action.yml'), 'utf8');
  for (const output of ['notify', 'notice']) assert.match(trigger, new RegExp(`value: \\$\\{\\{ steps\\.decide\\.outputs\\.${output} \\}\\}`));
});
