import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { condition, env, readWorkflow, ROOT, unique } from './workflow-jobs.mjs';

const { code, jobs, steps, step, keys, granted } = readWorkflow('spec-agent.yml');

test('each job holds only its own keys, and the agent\'s has none that can store or post', () => {
  assert.deepEqual(keys(), {
    prepare: [],
    agent: ['claude-code-oauth-token', 'otel-headers'],
    post: ['app-private-key'],
    request: ['test-app-private-key'],
    'keep-transcript': ['r2-access-key-id', 'r2-bucket', 'r2-endpoint', 'r2-secret-access-key', 'transcript-private-key'],
  });
  assert.doesNotMatch(code.slice(0, code.indexOf('\njobs:\n')), /^env:|secrets\./m);
  assert.doesNotMatch(code, /secrets\s*\[|toJSON\(\s*(secrets|github|needs)|secrets:\s*inherit/i);
  for (const job of ['agent', 'post', 'request']) assert.doesNotMatch(jobs[job], /github\.token|github\s*\[/, job);
  assert.doesNotMatch(jobs.agent, /create-github-app-token|app-client-id/);
});

test('only keep-transcript has a job token that can write, and only to delete the artifact', () => {
  assert.match(code, /^permissions: \{\}$/m);
  assert.deepEqual(granted(), {
    prepare: ['contents: read', 'issues: read'], agent: ['contents: read'], post: ['contents: read'], request: ['contents: read'],
    'keep-transcript': ['actions: write', 'contents: read'],
  });
  for (const name of Object.keys(jobs)) {
    for (const checkout of steps(name).filter(text => text.includes('actions/checkout@'))) assert.match(checkout, /persist-credentials: false/, name);
  }
});

test('the issue, the size approval and whether to run come from prepare, never from the agent\'s job', () => {
  assert.deepEqual(unique(code, /needs\.agent\.([\w.-]+)/g),
    ['outputs.agent', 'outputs.transcript-kept', 'outputs.transcript-key', 'outputs.withheld', 'result']);
  const post = step('post', 'Check and post the round');
  assert.equal(env(post, 'ISSUE_NUMBER'), '${{ needs.prepare.outputs.issue }}');
  assert.equal(env(post, 'SIZE_APPROVED'), '${{ needs.prepare.outputs.size-approved }}');
  assert.match(jobs.request, /issue: \$\{\{ needs\.prepare\.outputs\.issue \}\}/);
  assert.doesNotMatch(jobs.request, /needs\.agent/);
  // Only the harness is checked out next to a key.
  for (const job of ['post', 'request']) assert.equal(steps(job).filter(text => text.includes('actions/checkout@')).length, 1, job);
});

/** Evaluates an expression made of names, strings, ==, !=, && and ||, with a missing value as ''. */
const evaluate = (text, values) =>
  Function(`return ${text.replace('always()', 'true').replace(/\b(?:needs|github|inputs|steps)\.[\w.-]+/g, name => JSON.stringify(values[name] ?? ''))}`)();

test('each job runs when it should, on a first attempt and on a re-run', () => {
  const cases = [
    // [what happened, run, prepare's attempt, this attempt, the agent's job's result, post's outcome, agent, post, request run]
    ['a complete round', 'true', '1', '1', 'success', 'complete', true, true, true],
    ['a round with questions', 'true', '1', '1', 'success', 'questions', true, true, false],
    // GitHub skips the agent here anyway, because a job it needs failed. This checks only the conditions.
    ['prepare failed after deciding to run', 'true', '1', '1', 'skipped', '', true, true, false],
    ['nothing to do', 'false', '1', '1', 'skipped', '', false, false, false],
    ['the agent\'s job timed out', 'true', '1', '1', 'failure', '', true, true, false],
    ['only the agent\'s job was re-run', 'true', '1', '2', 'skipped', '', false, false, false],
    ['only post was re-run', 'true', '1', '2', 'success', 'complete', false, true, true],
  ];
  for (const [what, run, attempt, now, agent, outcome, ...expected] of cases) {
    const values = {
      'needs.prepare.outputs.run': run, 'needs.prepare.outputs.attempt': attempt, 'github.run_attempt': now,
      'needs.agent.result': agent, 'needs.post.outputs.outcome': outcome, 'inputs.holdout-repository': 'o/private',
    };
    assert.deepEqual(['agent', 'post', 'request'].map(job => evaluate(condition(jobs[job]), values)), expected, what);
  }
  // Without always(), GitHub skips a job when one it needs didn't succeed.
  for (const job of ['post', 'request', 'keep-transcript']) assert.match(condition(jobs[job]), /^always\(\)/, job);
});

test('files that were withheld, or lost on the way out or in, are never taken as handed over', () => {
  const withheld = jobs.agent.match(/^      withheld: \$\{\{ (.+) \}\}$/m)[1];
  const out = (give, handover) => evaluate(withheld, { 'steps.give.outputs.withheld': give, 'steps.handover.outcome': handover });
  assert.deepEqual([out('none', 'success'), out('none', 'failure'), out('secret', 'skipped'), out('unusable', 'skipped'), out('', 'skipped')],
    ['none', 'lost', 'secret', 'unusable', 'lost']);
  const answer = env(step('post', 'Check and post the round'), 'WITHHELD').slice(4, -3);
  const into = (fetched, given) => evaluate(answer, { 'steps.fetch.outcome': fetched, 'needs.agent.outputs.withheld': given });
  assert.deepEqual([into('success', 'none'), into('failure', 'none'), into('skipped', 'secret'), into('skipped', '')], ['none', 'lost', 'secret', 'lost']);
  assert.match(step('post', 'Fetch the round'), /continue-on-error: true/);
  assert.equal(condition(step('agent', 'Hand the round over')), 'steps.give.outputs.withheld == \'none\'');
});

test('the agent\'s jobs upload only the sealed transcript and the packed work, and look for their own tokens first', () => {
  for (const [workflow, work, pack] of [[readWorkflow('spec-agent.yml'), 'round', 'Pack the round'], [readWorkflow('implementer.yml'), 'work', 'Pack the work']]) {
    const uploads = workflow.steps('agent').filter(text => text.includes('actions/upload-artifact@')).map(text => env(text, 'path'));
    assert.deepEqual(uploads, ['${{ runner.temp }}/sealed/transcript.sealed', `\${{ runner.temp }}/${work}`]);
    const sealing = workflow.step('agent', 'Encrypt the transcript');
    assert.match(sealing, /if: always\(\) && steps\.agent\.outcome != 'skipped'\n\s+continue-on-error: true/);
    assert.match(sealing, /"\$RUNNER_TEMP\/sealed\/transcript\.sealed"$/m);
    assert.match(workflow.step('agent', pack), /SECRET_VALUES: \|\n\s+\$\{\{ secrets\.claude-code-oauth-token \}\}\n\s+\$\{\{ secrets\.otel-headers \}\}\n/);
  }
});

test('what one job hands over is what the next one reads', () => {
  const names = (job, action) => steps(job).filter(text => text.includes(`actions/${action}-artifact@`)).map(text => env(text, 'name'));
  assert.deepEqual([names('prepare', 'upload'), names('agent', 'download')], [['spec-input'], ['spec-input']]);
  assert.deepEqual([names('agent', 'upload'), names('post', 'download')], [['sealed-transcript-spec', 'spec-round'], ['spec-round']]);
  assert.match(step('agent', 'Pack the round'), /"\$RUNNER_TEMP\/round"$/m);
  assert.equal(env(step('post', 'Fetch the round'), 'path'), '${{ runner.temp }}/round');
  assert.match(step('post', 'Check and post the round'), /^ +id: post\n[^]*spec-post\.mjs "\$RUNNER_TEMP\/round"$/m);
  assert.match(jobs.post, /^      outcome: \$\{\{ steps\.post\.outputs\.outcome \}\}$/m);
  assert.match(step('prepare', 'Decide whether to start a round'), /^ +id: trigger$/m);
  assert.match(jobs.prepare, /^      attempt: \$\{\{ github\.run_attempt \}\}$/m);
  for (const name of ['run', 'issue', 'size-approved']) assert.ok(jobs.prepare.includes(`      ${name}: \${{ steps.trigger.outputs.${name} }}\n`), name);
});

test('the agent keeps its two file rules, its tracing and a model named in full', () => {
  const agent = step('agent', 'Run the spec agent');
  assert.match(agent, /AGENT_ALLOWED_TOOLS: \|\n {12}Read\(\.\/\*\*\)\n {12}Edit\(\.\/\.factory\/run\/\*\*\)\n {10}\w/);
  assert.match(agent, /AGENT_OTEL_TRACES: 'true'\n +AGENT_TRACE_REPOSITORY: ''\n/);
  assert.match(code, /^      model: \{ type: string, default: claude-[a-z]+-\d+-\d+ \}$/m);
});

test('the harness is this workflow\'s own commit, and leaves the workspace before the agent starts', () => {
  for (const name of Object.keys(jobs)) assert.match(step(name, 'Fetch the harness'), /repository: \$\{\{ job\.workflow_repository \}\}\n\s+ref: \$\{\{ job\.workflow_sha \}\}/, name);
  assert.match(steps('agent')[1], /mv harness "\$folder"/);
  const files = [...unique(code, /(?:\$HARNESS|harness\/plugins\/factory-harness)\/((?:ci|prompts)\/[\w-]+\.\w+)/g).map(file => `plugins/factory-harness/${file}`),
    ...unique(code, /\.\/harness\/(actions\/[\w-]+)/g)];
  assert.equal(files.length, 8, files.join());
  for (const file of files) assert.ok(fs.existsSync(path.join(ROOT, file)), file);
});

test('the documented caller gives what the workflow asks for, or the run wouldn\'t start', () => {
  const docs = fs.readFileSync(path.join(ROOT, 'docs/hooks.md'), 'utf8');
  const [, permissions, inputs, secrets] = docs.match(/^    permissions:\n((?:      .+\n)+)    uses: \S+\/spec-agent\.yml@\S+\n    with:\n((?:      .+\n)+)    secrets:\n((?:      .+\n)+)/m);
  const [declaredInputs, declaredSecrets] = code.slice(code.indexOf('    inputs:\n'), code.indexOf('\npermissions:')).split('    secrets:\n');
  const names = text => [...text.matchAll(/^ {6}([\w-]+):/gm)].map(m => m[1]).sort();
  assert.deepEqual(names(secrets), names(declaredSecrets));
  // Everything but the settings that have defaults.
  assert.deepEqual(names(inputs), names(declaredInputs).filter(name => !['max-turns', 'model'].includes(name)));
  assert.deepEqual(permissions.trim().split(/\n\s*/).sort(), ['actions: write', 'contents: read', 'issues: read']);
});
