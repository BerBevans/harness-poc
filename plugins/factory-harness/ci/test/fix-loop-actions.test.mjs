import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './workflow-jobs.mjs';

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
  line('    name: Fix');
  line('    if: needs.decide.outputs.run == \'true\'');
  line('      group: implement-${{ needs.decide.outputs.issue }}');
  line('      mode: fix');
  line('      build-run-attempt: ${{ github.event.workflow_run.run_attempt }}');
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
