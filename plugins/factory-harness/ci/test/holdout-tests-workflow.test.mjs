import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { testProblem } from '../holdout-tests.mjs';
import { condition, env, evaluate, readWorkflow, ROOT, unique } from './workflow-jobs.mjs';

const { code, jobs, steps, step, keys, granted } = readWorkflow('holdout-tests.yml');
const drafter = readWorkflow('holdout-draft.yml');

test('the agent\'s job holds only the Claude and telemetry tokens, and its job token can only read the private repo', () => {
  assert.deepEqual(keys(), drafter.keys());
  assert.match(code, /^permissions: \{\}$/m);
  assert.deepEqual(granted(), {
    prepare: ['contents: read', 'pull-requests: read'], agent: ['contents: read'], post: ['actions: write', 'contents: write', 'pull-requests: write'],
    notice: ['issues: write'], 'keep-transcript': ['actions: write'],
  });
  assert.doesNotMatch(code.slice(0, code.indexOf('\njobs:\n')), /^env:|secrets\./m);
  assert.doesNotMatch(code, /secrets\s*\[|toJSON\(\s*(secrets|github|needs)|secrets:\s*inherit/i);
  assert.doesNotMatch(jobs.agent, /github\.token|github\s*\[|GH_TOKEN|GITHUB_TOKEN/);
  for (const name of Object.keys(jobs)) {
    for (const checkout of steps(name).filter(text => text.includes('actions/checkout@'))) assert.match(checkout, /persist-credentials: false/, name);
  }
  // Only the harness is checked out where the token can write, so nothing from the agent is ever built there.
  assert.equal(steps('post').filter(text => text.includes('actions/checkout@')).length, 1);
});

test('post takes only answers from the agent\'s job, and everything it acts on from prepare', () => {
  assert.deepEqual(unique(code, /needs\.agent\.([\w.-]+)/g), ['outputs.agent', 'outputs.build', 'outputs.withheld', 'result']);
  const post = step('post', 'Check the tests and open their PR');
  const given = { AGENT_OUTCOME: 'needs.agent.outputs.agent', BUILD_OUTCOME: 'needs.agent.outputs.build', STATE_HASH: 'needs.prepare.outputs.state-hash', PRODUCT_COMMIT: 'needs.prepare.outputs.product-commit' };
  for (const [name, value] of Object.entries(given)) assert.equal(env(post, name), `\${{ ${value} }}`);
  // Not the step's conclusion, which continue-on-error makes a success whatever happened.
  assert.match(jobs.agent, /^      agent: \$\{\{ steps\.agent\.outcome \}\}$/m);
  assert.match(jobs.agent, /^      build: \$\{\{ steps\.build\.outcome \}\}$/m);
  assert.match(step('agent', 'Build the tests'), /id: build\n +if: steps\.agent\.outcome == 'success'\n +continue-on-error: true\n[^]*\/ci\/dotnet\.mjs" build "\$TEST_PROJECT"$/m);
  // Without either of these the agent and post are skipped, and the run is green with nothing done.
  assert.match(jobs.prepare, /^      attempt: \$\{\{ github\.run_attempt \}\}$/m);
  assert.match(step('prepare', 'Read the scenarios and the spec'), /^ +id: prepare$/m);
  for (const name of ['run', 'issue', 'file', 'state-hash']) assert.ok(jobs.prepare.includes(`      ${name}: \${{ steps.prepare.outputs.${name} }}\n`), name);
  for (const [name, id] of [['commit', 'checkout'], ['product-commit', 'product']]) assert.ok(jobs.prepare.includes(`      ${name}: \${{ steps.${id}.outputs.commit }}\n`), name);
  assert.match(step('agent', 'Check out the tests'), /ref: \$\{\{ needs\.prepare\.outputs\.commit \}\}\n/);
  assert.match(step('agent', 'Check out the product'), /ref: \$\{\{ needs\.prepare\.outputs\.product-commit \}\}\n/);
  for (const name of Object.keys(jobs).filter(job => job !== 'notice')) assert.match(step(name, 'Fetch the harness'), /repository: \$\{\{ job\.workflow_repository \}\}\n\s+ref: \$\{\{ job\.workflow_sha \}\}/, name);
});

test('the documented caller gives what the workflow asks for, or the run wouldn\'t start', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs/hooks.md'), 'utf8');
  const [, inputs, secrets] = docs.match(/^    uses: \S+\/holdout-tests\.yml@\S+\n    with:\n((?:      .+\n)+)    secrets:\n((?:      .+\n)+)/m);
  const [declaredInputs, declaredSecrets] = code.slice(code.indexOf('    inputs:\n'), code.indexOf('\npermissions:')).split('    secrets:\n');
  const names = text => [...text.matchAll(/^ {6}([\w-]+):/gm)].map(m => m[1]).sort();
  assert.deepEqual(names(secrets), names(declaredSecrets));
  assert.deepEqual(names(inputs), names(declaredInputs).filter(name => !['max-turns', 'model'].includes(name)));
});

test('the jobs run, fail and lose files exactly as the drafter\'s do', () => {
  for (const job of ['agent', 'post', 'notice', 'keep-transcript']) {
    assert.equal(condition(jobs[job]), condition(drafter.jobs[job]), job);
    assert.equal(jobs[job].match(/^    needs: .+$/m)[0], drafter.jobs[job].match(/^    needs: .+$/m)[0], job);
  }
  const withheld = /^      withheld: .+$/m;
  assert.equal(jobs.agent.match(withheld)[0], drafter.jobs.agent.match(withheld)[0]);
  assert.equal(env(step('post', 'Check the tests and open their PR'), 'WITHHELD'), env(drafter.step('post', 'Check the draft and open its PR'), 'WITHHELD'));
  assert.match(step('post', 'Fetch the tests'), /^ +id: fetch\n[^]*continue-on-error: true/m);
  assert.equal(condition(step('agent', 'Hand the tests over')), 'steps.pack.outputs.withheld == \'none\'');
  const title = issue => evaluate(env(step('notice', 'Tell the owner about a failure'), 'ISSUE_NUMBER').slice(4, -3), issue);
  assert.deepEqual([title({ 'needs.prepare.outputs.issue': '5' }), title({ 'inputs.issue': '6' }), title({})], ['5', '6', 'unknown']);
});

test('what one job hands over is what the next one reads, and the agent\'s job uploads nothing else', () => {
  const parts = (job, action) => steps(job).filter(text => text.includes(`actions/${action}-artifact@`)).map(text => `${env(text, 'name')} ${env(text, 'path').replace('${{ runner.temp }}/', '')}`);
  assert.deepEqual(parts('prepare', 'upload'), ['tests-input input', 'tests-state state/state.json']);
  assert.deepEqual(parts('agent', 'download'), ['tests-input input']);
  assert.deepEqual(parts('agent', 'upload'), ['sealed-transcript-holdout-tests sealed/transcript.sealed', 'tests-file tests']);
  assert.deepEqual(parts('post', 'download'), ['tests-state state', 'tests-file tests']);
  assert.match(step('prepare', 'Add any current tests to the input'), /cp "\$TEST_FILE" "\$RUNNER_TEMP\/input\/current\.cs"/);
  assert.match(step('agent', 'Put the input in place'), /cp "\$RUNNER_TEMP\/input\/current\.cs" "\$TEST_FILE"/);
  assert.match(step('agent', 'Pack the tests'), /SECRET_VALUES: \|\n\s+\$\{\{ secrets\.claude-code-oauth-token \}\}\n\s+\$\{\{ secrets\.otel-headers \}\}\n[^]*"\$RUNNER_TEMP\/tests" "\$TEST_FILE"$/m);
  assert.match(jobs['keep-transcript'], /^          role: holdout-tests$/m);
  assert.match(step('agent', 'Encrypt the transcript'), /if: always\(\) && steps\.agent\.outcome != 'skipped'\n\s+continue-on-error: true[^]*AGENT_ROLE: holdout-tests\n/);
});

test('the agent can write only its test file, build only the test project, and sends no traces', () => {
  const agent = step('agent', 'Run the holdout tester');
  assert.match(agent, /AGENT_ALLOWED_TOOLS: \|\n {12}Read\(\.\/\*\*\)\n {12}Edit\(\.\/\$\{\{ needs\.prepare\.outputs\.file \}\}\)\n {12}Bash\(factory build \$\{\{ inputs\.test-project \}\}\*\)\n {10}\w/);
  assert.equal(env(agent, 'AGENT_OTEL_TRACES'), '\'false\'');
  assert.match(steps('agent')[1], /mv harness "\$folder"/);
  assert.ok(steps('prepare')[0].includes('name: Check out the tests'), 'a later checkout into the root would delete the harness');
  for (const file of unique(code, /(?:\$HARNESS|harness\/plugins\/factory-harness)\/((?:ci|prompts)\/[\w-]+\.\w+)/g)) assert.ok(fs.existsSync(path.join(ROOT, 'plugins/factory-harness', file)), file);
});

test('what the prompt asks for is what the script accepts', () => {
  const prompt = fs.readFileSync(path.join(ROOT, 'plugins/factory-harness/prompts/holdout-tester.md'), 'utf8');
  const trait = prompt.match(/`(\[Trait\(.+?\)\])`/)[1];
  const [whole, part] = [...prompt.matchAll(/`(\/\/ Not tested: .+?)`/g)].map(([, line]) => line);
  const text = `namespace P;\n\npublic class Issue5Tests\n{\n    ${trait}\n    ${part}\n    ${whole.replace('scenario 3', 'scenario 4')}\n}\n`;
  assert.equal(testProblem(text, { issue: 5, scenarios: '### 3. One\n\n### 4. Two\n' }), null);
});
