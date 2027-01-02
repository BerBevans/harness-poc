import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FACTORY_IDENTITY, stepOutputs } from '../branch-prep.mjs';
import { IMPLEMENTER_ALLOWED_TOOLS } from '../factory-launcher.mjs';
import { FIX_JOB_NAMES } from '../fix-trigger.mjs';
import { condition, env, readWorkflow, ROOT, unique } from './workflow-jobs.mjs';

const { code, jobs, steps, step, keys, granted } = readWorkflow('implementer.yml');

test('each job holds only its own keys, and the agent\'s has none that can store, push or post', () => {
  assert.deepEqual(keys(), {
    prepare: [],
    agent: ['claude-code-oauth-token', 'otel-headers'],
    post: ['app-private-key'],
    'keep-transcript': ['r2-access-key-id', 'r2-bucket', 'r2-endpoint', 'r2-secret-access-key', 'transcript-private-key'],
  });
  // A key set for the whole workflow would reach every job.
  assert.doesNotMatch(code.slice(0, code.indexOf('\njobs:\n')), /^env:|secrets\./m);
  // Another way to write a secret or a token would get past the list above.
  assert.doesNotMatch(code, /secrets\s*\[|toJSON\(\s*(secrets|github|needs)|secrets:\s*inherit/i);
  for (const job of ['agent', 'post']) assert.doesNotMatch(jobs[job], /github\.token|github\s*\[/, job);
  assert.doesNotMatch(jobs.agent, /create-github-app-token|app-client-id/);
});

test('only keep-transcript has a job token that can write, and only to delete the artifact', () => {
  assert.match(code, /^permissions: \{\}$/m);
  assert.deepEqual(granted(), {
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
    ['outputs.agent', 'outputs.tests', 'outputs.transcript-kept', 'outputs.transcript-key', 'outputs.uncommitted', 'outputs.withheld', 'result']);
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

/** Whether a job runs, given prepare's outputs, the agent's job's result and the attempt being run. */
function runs(job, { prepare, agent, attempt = '1' }) {
  const values = { 'github.run_attempt': attempt, 'needs.agent.result': agent, ...Object.fromEntries(Object.entries(prepare).map(([key, value]) => [`needs.prepare.outputs.${key}`, value])) };
  // Without always(), GitHub skips a job when one it needs didn't succeed.
  const needsPassed = job === 'post' ? agent === 'success' : prepare['fix-input'] !== 'failure';
  if (!condition(jobs[job]).startsWith('always()') && !needsPassed) return false;
  const text = condition(jobs[job]).replace('always()', 'true').replace(/\b(?:needs|github|inputs)\.[\w.-]+/g, name => JSON.stringify(values[name] ?? ''));
  return Function(`return ${text}`)();
}

test('the agent and post run when they should, on a first attempt and on a re-run', () => {
  const ready = { attempt: '1', run: 'true', prepared: 'true' };
  const cases = [
    // [what happened, prepare's outputs, the agent's job's result, the attempt, agent runs, post runs]
    ['a normal run', ready, 'success', '1', true, true],
    ['the agent\'s job failed, timed out or was cancelled', ready, 'failure', '1', true, true],
    ['nothing to do', { attempt: '1', run: 'false' }, 'skipped', '1', false, false],
    ['prepare stopped the run', { attempt: '1', run: 'true', prepared: 'false', stopped: '{}' }, 'skipped', '1', false, true],
    ['prepare failed partway', { attempt: '1', run: 'true' }, 'skipped', '1', false, true],
    ['a fix run\'s input couldn\'t be built', { ...ready, 'fix-input': 'failure' }, 'skipped', '1', false, false],
    ['only post was re-run', ready, 'success', '2', false, true],
    ['only post was re-run, after prepare stopped the run', { attempt: '1', run: 'true', prepared: 'false', stopped: '{}' }, 'skipped', '2', false, true],
    ['the agent\'s job was re-run without prepare', ready, 'skipped', '2', false, false],
    ['everything was re-run', { ...ready, attempt: '2' }, 'success', '2', true, true],
  ];
  for (const [what, prepare, agent, attempt, agentRuns, postRuns] of cases) {
    assert.equal(runs('agent', { prepare, agent, attempt }), agentRuns, `agent: ${what}`);
    assert.equal(runs('post', { prepare, agent, attempt }), postRuns, `post: ${what}`);
  }
});

test('a run that prepare stopped reaches post as one line holding the whole plan', () => {
  const lines = stepOutputs(7, { problem: 'the issue has no spec' }).trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[0], 'prepared=false');
  const plan = JSON.parse(lines[1].replace(/^stopped=/, ''));
  assert.deepEqual([plan.issue, plan.push, plan.pr, plan.outcome], [7, false, null, null]);
  assert.match(plan.comment, /the issue has no spec/);
  assert.match(jobs.prepare, /^      stopped: \$\{\{ steps\.prep\.outputs\.stopped \}\}$/m);
});

test('a failed download or plan still reaches the comment', () => {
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

test('the jobs hand on the answers the others act on, or a run could end green with nothing done', () => {
  const given = {
    prepare: { attempt: 'github.run_attempt', run: 'steps.trigger.outputs.run', issue: 'steps.trigger.outputs.issue', prepared: 'steps.prep.outputs.prepared',
      'base-sha': 'steps.prep.outputs.base-sha', 'main-sha': 'steps.prep.outputs.main-sha', 'fix-input': 'steps.fix-input.outcome' },
    // Not the conclusion, which continue-on-error makes a success whatever happened.
    agent: { agent: 'steps.agent.outcome', tests: 'steps.tests.outcome', uncommitted: 'steps.give.outputs.uncommitted' },
  };
  for (const [job, outputs] of Object.entries(given)) for (const [name, value] of Object.entries(outputs)) assert.ok(jobs[job].includes(`      ${name}: \${{ ${value} }}\n`), `${job}: ${name}`);
  const ids = {
    prepare: { trigger: 'Decide whether to start a run', prep: 'Prepare the branch', 'fix-input': 'Add the failing checks to the input' },
    agent: { agent: 'Run the implementer', tests: 'Run the tests', give: 'Pack the work', handover: 'Hand the work over' },
    post: { plan: 'Check the work and plan what to post', token: 'Create the implementer App\'s token' },
  };
  for (const [job, named] of Object.entries(ids)) for (const [id, title] of Object.entries(named)) assert.match(step(job, title), new RegExp(`^ {8}id: ${id}$`, 'm'), `${job}: ${id}`);
  const plan = step('post', 'Check the work and plan what to post');
  for (const [name, output] of [['AGENT_OUTCOME', 'agent'], ['TESTS_OUTCOME', 'tests'], ['WITHHELD', 'withheld'], ['UNCOMMITTED', 'uncommitted']]) assert.equal(env(plan, name), `\${{ needs.agent.outputs.${output} }}`);
});

test('a plan from a stopped preparation is posted as it is, and posting never depends on the plan\'s outcome', () => {
  assert.match(step('post', 'Check the work and plan what to post'),
    /if \[ -n "\$STOPPED_PLAN" \]; then\n +printf '%s\\n' "\$STOPPED_PLAN" > "\$RUNNER_TEMP\/plan\.json"\n +else\n +node "\$HARNESS\/ci\/implement-handover\.mjs" take-work "\$RUNNER_TEMP\/handed-over" "\$RUNNER_TEMP\/plan\.json"\n +fi/);
  assert.match(step('post', 'Post the run'), /implement-post\.mjs" "\$RUNNER_TEMP\/plan\.json"$/m);
  for (const name of ['Create the implementer App\'s token', 'Post the run']) assert.equal(condition(step('post', name)), undefined, name);
});

test('mode fix rechecks the issue in place of the ready trigger, and only a known mode runs', () => {
  const decide = step('prepare', 'Decide whether to start a run');
  assert.match(decide, /implement\) node "\$HARNESS\/ci\/factory-trigger\.mjs" implement /);
  assert.match(decide, /fix\) node "\$HARNESS\/ci\/fix-trigger\.mjs" recheck ;;/);
  assert.match(decide, /\*\) echo "::error::mode must be implement or fix.*exit 1 ;;/);
  assert.match(code, /^      mode: \{ type: string, default: implement \}$/m);
  assert.match(code, /^      max-turns: \{ type: string, default: '100' \}$/m);
  assert.match(code, /^      model: \{ type: string, default: claude-sonnet-5-6 \}$/m);
  const given = { FACTORY_MODE: 'mode', FIX_ISSUE: 'fix-issue', FIX_HEAD: 'fix-head', BUILD_RUN_ID: 'build-run-id', BUILD_RUN_ATTEMPT: 'build-run-attempt' };
  for (const [name, input] of Object.entries(given)) assert.equal(env(decide, name), `\${{ inputs.${input} }}`, name);
  assert.equal(env(step('prepare', 'Prepare the branch'), 'FACTORY_SIZE_APPROVED'), '${{ steps.trigger.outputs.size-approved }}', 'both modes give the size approval');
  assert.match(step('prepare', 'Check out the product'), /fetch-depth: 0/);
});

test('a fix run adds the failed attempt\'s failures to the input before the branch is packed', () => {
  const add = step('prepare', 'Add the failing checks to the input');
  assert.equal(condition(add), 'inputs.mode == \'fix\' && steps.prep.outputs.prepared == \'true\'');
  assert.equal(env(add, 'BUILD_RUN_ID'), '${{ inputs.build-run-id }}');
  assert.equal(env(add, 'BUILD_RUN_ATTEMPT'), '${{ inputs.build-run-attempt }}');
  assert.match(add, /fix-input\.mjs" "\$RUNNER_TEMP\/failures\.md"\n[^]*cat "\$RUNNER_TEMP\/failures\.md" >> \.factory\/run\/input\.md$/m);
  assert.doesNotMatch(add, /continue-on-error/, 'a fix run without its input mustn\'t reach the agent');
  const order = steps('prepare').map(text => text.match(/name: (.+)/)[1]);
  assert.deepEqual(order.slice(-4), ['Prepare the branch', 'Add the failing checks to the input', 'Pack the branch', 'Hand the branch over']);
});

test('the App\'s token is created after the plan, for contents, pull requests and issues only', () => {
  assert.deepEqual(steps('post').map(text => text.match(/name: (.+)/)[1]).slice(-3), ['Check the work and plan what to post', 'Create the implementer App\'s token', 'Post the run']);
  assert.deepEqual(step('post', 'Create the implementer App\'s token').match(/permission-[a-z-]+: \w+/g),
    ['permission-contents: write', 'permission-pull-requests: write', 'permission-issues: write']);
});

test('the harness is this workflow\'s own commit, and leaves the workspace before the agent starts', () => {
  for (const name of Object.keys(jobs)) assert.match(step(name, 'Fetch the harness'), /repository: \$\{\{ job\.workflow_repository \}\}\n\s+ref: \$\{\{ job\.workflow_sha \}\}/, name);
  assert.match(steps('agent')[1], /mv harness "\$folder"/);
  const scripts = unique(code, /\$HARNESS\/((?:ci|prompts)\/[\w-]+\.\w+)/g);
  assert.ok(scripts.length >= 11, scripts.join());
  for (const script of scripts) assert.ok(fs.existsSync(path.join(ROOT, 'plugins/factory-harness', script)), script);
});

test('the fix loop counts the agent\'s job', () => {
  assert.ok(FIX_JOB_NAMES.includes('Fix / agent'));
  assert.doesNotMatch(jobs.agent, /^    name:/m, 'a name would replace the id in "Fix / agent"');
});

test('the documented callers give what the workflow asks for, or the run wouldn\'t start', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs/hooks.md'), 'utf8');
  const callers = [...docs.matchAll(/^    permissions:\n((?:      .+\n)+)    uses: \S+\/implementer\.yml@\S+\n    with:\n((?:      .+\n)+)    secrets:\n((?:      .+\n)+)/gm)];
  assert.equal(callers.length, 2);
  const [declaredInputs, declaredSecrets] = code.slice(code.indexOf('    inputs:\n'), code.indexOf('\npermissions:')).split('    secrets:\n');
  const names = text => [...text.matchAll(/^ {6}([\w-]+):/gm)].map(m => m[1]);
  const required = text => [...text.matchAll(/^ {6}([\w-]+):.*required: true/gm)].map(m => m[1]);
  const asked = unique(code.slice(code.indexOf('\njobs:\n')), /^      ([a-z-]+: (?:read|write))\b/gm)
    .filter((scope, _, all) => !(scope.endsWith(': read') && all.includes(scope.replace('read', 'write'))));
  // The workflow doesn't require these, but a fix run stops without its own inputs, and a missing key loses the transcript.
  const wanted = [[], ['mode', 'fix-issue', 'fix-head', 'build-run-id', 'build-run-attempt']];
  callers.forEach(([, permissions, inputs, secrets], i) => {
    assert.deepEqual(names(inputs).filter(name => /^(?:mode|fix-|build-)/.test(name)), wanted[i]);
    assert.deepEqual(names(secrets).sort(), names(declaredSecrets).sort());
    assert.deepEqual(permissions.trim().split(/\n\s*/).sort(), asked);
    for (const [given, declared] of [[inputs, declaredInputs], [secrets, declaredSecrets]]) {
      assert.deepEqual(names(given).filter(name => !names(declared).includes(name)), [], 'the workflow has no such input or secret');
      assert.deepEqual(required(declared).filter(name => !names(given).includes(name)), [], 'a required one is missing');
    }
  });
});
