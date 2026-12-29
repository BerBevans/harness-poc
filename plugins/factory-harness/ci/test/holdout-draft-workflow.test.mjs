import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_SCENARIOS } from '../holdout-draft.mjs';
import { condition, env, evaluate, readWorkflow, ROOT, unique } from './workflow-jobs.mjs';

const { code, jobs, steps, step, keys, granted } = readWorkflow('holdout-draft.yml');

test('the agent\'s job holds only the Claude and telemetry tokens, and its job token can do nothing', () => {
  assert.deepEqual(keys(), {
    prepare: [],
    agent: ['claude-code-oauth-token', 'otel-headers'],
    post: [],
    notice: [],
    'keep-transcript': ['r2-access-key-id', 'r2-bucket', 'r2-endpoint', 'r2-secret-access-key', 'transcript-private-key'],
  });
  assert.match(code, /^permissions: \{\}$/m);
  assert.deepEqual(granted(), {
    prepare: ['contents: read', 'pull-requests: read'], agent: [], post: ['contents: write', 'pull-requests: write'],
    notice: ['issues: write'], 'keep-transcript': ['actions: write'],
  });
  assert.doesNotMatch(code.slice(0, code.indexOf('\njobs:\n')), /^env:|secrets\./m);
  assert.doesNotMatch(code, /secrets\s*\[|toJSON\(\s*(secrets|github|needs)|secrets:\s*inherit/i);
  assert.doesNotMatch(jobs.agent, /github\.token|github\s*\[|GH_TOKEN|GITHUB_TOKEN/);
  for (const name of Object.keys(jobs)) {
    for (const checkout of steps(name).filter(text => text.includes('actions/checkout@'))) assert.match(checkout, /persist-credentials: false/, name);
  }
  // Only the harness is checked out where the token can write.
  assert.equal(steps('post').filter(text => text.includes('actions/checkout@')).length, 1);
});

test('post takes only the agent\'s answer from its job, and checks what prepare read by prepare\'s own hash', () => {
  assert.deepEqual(unique(code, /needs\.agent\.([\w.-]+)/g), ['outputs.agent', 'outputs.withheld', 'result']);
  const post = step('post', 'Check the draft and open its PR');
  assert.equal(env(post, 'STATE_HASH'), '${{ needs.prepare.outputs.state-hash }}');
  assert.equal(env(post, 'AGENT_OUTCOME'), '${{ needs.agent.outputs.agent }}');
  assert.equal(env(post, 'ISSUE_NUMBER'), '${{ inputs.issue }}');
  assert.match(jobs.agent, /^      agent: \$\{\{ steps\.agent\.outcome \}\}$/m);
  assert.match(jobs.prepare, /^      attempt: \$\{\{ github\.run_attempt \}\}$/m);
  assert.match(step('prepare', 'Read the spec and any current draft'), /^ +id: prepare$/m);
  assert.equal(env(step('prepare', 'Read the spec and any current draft'), 'AUTOMATIC'), '${{ inputs.automatic }}');
  for (const name of ['run', 'state-hash']) assert.ok(jobs.prepare.includes(`      ${name}: \${{ steps.prepare.outputs.${name} }}\n`), name);
});

test('each job runs when it should, on a first attempt and on a re-run', () => {
  const cases = [
    // [what happened, run, prepare's attempt, this attempt, the agent's job's result, agent, post run]
    ['a draft', 'true', '1', '1', 'success', true, true],
    ['the scenarios are already approved', 'false', '1', '1', 'skipped', false, false],
    ['the agent\'s job timed out', 'true', '1', '1', 'cancelled', true, true],
    ['only the agent\'s job was re-run', 'true', '1', '2', 'skipped', false, false],
    ['only post was re-run', 'true', '1', '2', 'success', false, true],
  ];
  for (const [what, run, attempt, now, agent, ...expected] of cases) {
    const values = { 'needs.prepare.outputs.run': run, 'needs.prepare.outputs.attempt': attempt, 'github.run_attempt': now, 'needs.agent.result': agent };
    assert.deepEqual(['agent', 'post'].map(job => evaluate(condition(jobs[job]), values)), expected, what);
  }
  for (const job of ['post', 'keep-transcript']) assert.match(condition(jobs[job]), /^always\(\)/, job);
  // A job that times out can end as cancelled, which failure() and cancelled() both miss from another job.
  assert.equal(condition(jobs.notice), 'always() && (contains(needs.*.result, \'failure\') || contains(needs.*.result, \'cancelled\'))');
  assert.match(jobs.notice, /^    needs: \[prepare, agent, post\]$/m);
});

test('files that were withheld, or lost on the way out or in, are never taken as handed over', () => {
  const withheld = jobs.agent.match(/^      withheld: \$\{\{ (.+) \}\}$/m)[1];
  const out = (pack, handover) => evaluate(withheld, { 'steps.pack.outputs.withheld': pack, 'steps.handover.outcome': handover });
  assert.deepEqual([out('none', 'success'), out('none', 'failure'), out('secret', 'skipped'), out('', 'skipped')], ['none', 'lost', 'secret', 'lost']);
  const answer = env(step('post', 'Check the draft and open its PR'), 'WITHHELD').slice(4, -3);
  const into = (fetched, given) => evaluate(answer, { 'steps.fetch.outcome': fetched, 'needs.agent.outputs.withheld': given });
  assert.deepEqual([into('success', 'none'), into('failure', 'none'), into('skipped', 'secret'), into('skipped', '')], ['none', 'lost', 'secret', 'lost']);
  assert.match(step('post', 'Fetch the draft'), /^ +id: fetch\n[^]*continue-on-error: true/m);
  assert.equal(condition(step('agent', 'Hand the draft over')), 'steps.pack.outputs.withheld == \'none\'');
});

test('what one job hands over is what the next one reads, and the agent\'s job uploads nothing else', () => {
  const parts = (job, action) => steps(job).filter(text => text.includes(`actions/${action}-artifact@`)).map(text => `${env(text, 'name')} ${env(text, 'path')}`);
  assert.deepEqual(parts('prepare', 'upload'), ['draft-input ${{ runner.temp }}/input/input.md', 'draft-state ${{ runner.temp }}/state/state.json']);
  assert.deepEqual(parts('agent', 'download'), ['draft-input .factory/run']);
  assert.deepEqual(parts('agent', 'upload'), ['sealed-transcript-holdout-draft ${{ runner.temp }}/sealed/transcript.sealed', 'draft-files ${{ runner.temp }}/draft']);
  assert.deepEqual(parts('post', 'download'), ['draft-state ${{ runner.temp }}/state', 'draft-files ${{ runner.temp }}/draft']);
  assert.match(step('prepare', 'Read the spec and any current draft'), /prepare "\$RUNNER_TEMP\/input" "\$RUNNER_TEMP\/state\/state\.json"$/m);
  assert.match(jobs['keep-transcript'], /^          role: holdout-draft$/m);
  assert.match(step('agent', 'Hand the encrypted transcript over'), /if: always\(\) && steps\.transcript\.outputs\.kept == 'sealed'\n\s+continue-on-error: true\n/);
  assert.match(step('agent', 'Encrypt the transcript'), /if: always\(\) && steps\.agent\.outcome != 'skipped'\n\s+continue-on-error: true[^]*AGENT_ROLE: holdout-draft\n[^]*"\$RUNNER_TEMP\/sealed\/transcript\.sealed"$/m);
  assert.match(step('agent', 'Pack the draft'), /SECRET_VALUES: \|\n\s+\$\{\{ secrets\.claude-code-oauth-token \}\}\n\s+\$\{\{ secrets\.otel-headers \}\}\n[^]*"\$RUNNER_TEMP\/draft" scenarios\.md gaps\.md$/m);
  assert.match(step('post', 'Check the draft and open its PR'), /post "\$RUNNER_TEMP\/draft" "\$RUNNER_TEMP\/state\/state\.json"$/m);
});

test('the agent keeps its two file rules, sends no traces, and the harness is this workflow\'s own commit, out of its reach', () => {
  assert.match(step('agent', 'Run the holdout drafter'), /AGENT_ALLOWED_TOOLS: \|\n {12}Read\(\.\/\*\*\)\n {12}Edit\(\.\/\.factory\/run\/\*\*\)\n {10}\w/);
  assert.equal(env(step('agent', 'Run the holdout drafter'), 'AGENT_OTEL_TRACES'), '\'false\'');
  for (const name of Object.keys(jobs).filter(job => job !== 'notice')) assert.match(step(name, 'Fetch the harness'), /repository: \$\{\{ job\.workflow_repository \}\}\n\s+ref: \$\{\{ job\.workflow_sha \}\}/, name);
  assert.match(steps('agent')[1], /mv harness "\$folder"/);
  const files = [...unique(code, /(?:\$HARNESS|harness\/plugins\/factory-harness)\/((?:ci|prompts)\/[\w-]+\.\w+)/g).map(file => `plugins/factory-harness/${file}`),
    ...unique(code, /\.\/harness\/(actions\/[\w-]+)/g)];
  assert.equal(files.length, 6, files.join());
  for (const file of files) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
});

test('the documented caller gives what the workflow asks for, or the run wouldn\'t start', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs/hooks.md'), 'utf8');
  const [, permissions, inputs, secrets] = docs.match(/^    permissions:\n((?:      .+\n)+)    uses: \S+\/holdout-draft\.yml@\S+\n    with:\n((?:      .+\n)+)    secrets:\n((?:      .+\n)+)/m);
  const [declaredInputs, declaredSecrets] = code.slice(code.indexOf('    inputs:\n'), code.indexOf('\npermissions:')).split('    secrets:\n');
  const names = text => [...text.matchAll(/^ {6}([\w-]+):/gm)].map(m => m[1]).sort();
  assert.deepEqual(names(secrets), names(declaredSecrets));
  assert.deepEqual(names(inputs), names(declaredInputs).filter(name => !['max-turns', 'model'].includes(name)));
  assert.deepEqual(permissions.trim().split(/\n\s*/).sort(), ['actions: write', 'contents: write', 'issues: write', 'pull-requests: write']);
});

test('the prompt names the files and the limit this script checks', () => {
  const prompt = fs.readFileSync(path.join(ROOT, 'plugins/factory-harness/prompts/holdout-drafter.md'), 'utf8');
  for (const name of ['input.md', 'scenarios.md', 'gaps.md']) assert.ok(prompt.includes(`.factory/run/${name}`), name);
  assert.equal(MAX_SCENARIOS, 5);
  assert.match(prompt, /Write at most five,/);
});

test('the request starts the workflow the docs name, with a token for Actions only', () => {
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
