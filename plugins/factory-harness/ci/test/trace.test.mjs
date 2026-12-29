import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { test } from 'node:test';
import { agentSpans, agentTrace, issueTrace, sendSpans } from '../trace.mjs';
import { telemetryEnvironment } from '../run-agent.mjs';

const EXPECTED_IDS = { traceId: 'b97866b0ee33537118ec28739182b9b0', rootSpanId: 'a50eff8ca7b1d9b2' };
const JOB = {
  GITHUB_REPOSITORY: 'owner/product', GITHUB_RUN_ID: '100', GITHUB_RUN_ATTEMPT: '1', GITHUB_JOB: 'implement',
  AGENT_ROLE: 'implement', FACTORY_ISSUE: '35',
};
const spansOf = body => body.resourceSpans[0].scopeSpans[0].spans;
const bodyFor = (passed = true) => agentSpans({
  trace: agentTrace(JOB), issue: '35', role: 'implement', startedAt: 1000, endedAt: 5000, passed,
  attributes: { 'factory.role': 'implement', 'factory.model': undefined },
});

test('an issue\'s IDs never change, or later runs would land in another trace', () => {
  assert.deepEqual(issueTrace('owner/product', '35'), EXPECTED_IDS);
  assert.deepEqual(issueTrace('Owner/Product', 35), EXPECTED_IDS, 'the name\'s case and the number\'s type don\'t matter');
});

test('each issue and each repo has its own trace', () => {
  const ids = [['owner/product', '35'], ['owner/product', '36'], ['owner/other', '35']].map(([repo, issue]) => issueTrace(repo, issue).traceId);
  assert.equal(new Set(ids).size, 3);
});

test('every run of an issue shares its trace, with a span of its own', () => {
  const runs = [{}, { GITHUB_RUN_ID: '101' }, { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_JOB: 'fix' }, { AGENT_ROLE: 'reviewer' }].map(change => agentTrace({ ...JOB, ...change }));
  assert.equal(new Set(runs.map(run => run.traceId)).size, 1);
  assert.equal(new Set(runs.map(run => run.spanId)).size, runs.length);
  assert.deepEqual(agentTrace(JOB), runs[0], 'the same run always gets the same span');
  assert.match(runs[0].traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
});

test('a run in another repo joins the product issue\'s trace when told the product repo', () => {
  const other = agentTrace({ ...JOB, GITHUB_REPOSITORY: 'owner/private', AGENT_TRACE_REPOSITORY: 'owner/product' });
  assert.equal(other.traceId, agentTrace(JOB).traceId);
  assert.notEqual(other.spanId, agentTrace(JOB).spanId);
});

test('a run without an issue number, or outside a workflow, gets no trace', () => {
  for (const change of [{ FACTORY_ISSUE: '' }, { FACTORY_ISSUE: undefined }, { FACTORY_ISSUE: '0' }, { FACTORY_ISSUE: '35;x' }, { GITHUB_RUN_ID: '' }, { GITHUB_REPOSITORY: '' }]) {
    assert.equal(agentTrace({ ...JOB, ...change }), null, JSON.stringify(change));
  }
});

test('the run\'s span sits under the issue\'s root span and says only whether it passed', () => {
  const { traceId, rootSpanId, spanId } = agentTrace(JOB);
  const [root, run] = spansOf(bodyFor(false));
  assert.deepEqual([root.traceId, root.spanId, root.parentSpanId], [traceId, rootSpanId, undefined]);
  assert.deepEqual([run.traceId, run.spanId, run.parentSpanId], [traceId, spanId, rootSpanId]);
  assert.deepEqual([run.startTimeUnixNano, run.endTimeUnixNano], ['1000000000', '5000000000']);
  assert.deepEqual(run.status, { code: 2 });
  assert.deepEqual(run.attributes, [{ key: 'factory.role', value: { stringValue: 'implement' } }], 'unset attributes are left out');
  assert.deepEqual(spansOf(bodyFor())[1].status, { code: 1 });
});

async function serve(t, handler) {
  const seen = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => { seen.push({ path: request.url, headers: request.headers, text }); handler(response); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, endpoint: `http://127.0.0.1:${server.address().port}/otlp/` };
}

test('spans are posted as JSON to the endpoint\'s traces path, with its headers', async t => {
  const { seen, endpoint } = await serve(t, response => response.end('{}'));
  const line = await sendSpans({ endpoint, headers: { Authorization: 'Basic abc' }, body: bodyFor() });
  assert.equal(seen[0].path, '/otlp/v1/traces');
  assert.equal(seen[0].headers.authorization, 'Basic abc');
  assert.equal(seen[0].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(seen[0].text), bodyFor());
  assert.match(line, /^Sent spans to trace [0-9a-f]{32}\.$/);
});

test('a refused, redirected, unanswered or impossible send is a warning without the header or the reply', async t => {
  const send = endpoint => sendSpans({ endpoint, headers: { Authorization: 'Basic secret-token' }, body: bodyFor(), timeout: 200 });
  const refused = await send((await serve(t, response => response.writeHead(401).end('bad secret-token'))).endpoint);
  assert.match(refused, /^::warning::.*HTTP status 401/);
  const target = await serve(t, response => response.end());
  const redirected = await send((await serve(t, response => response.writeHead(307, { location: target.endpoint }).end())).endpoint);
  assert.equal(target.seen.length, 0, 'the header isn\'t taken to another host');
  const unanswered = await send((await serve(t, () => {})).endpoint);
  for (const line of [refused, redirected, unanswered, await send('http://127.0.0.1:1')]) {
    assert.match(line, /^::warning::/);
    assert.doesNotMatch(line, /secret/);
  }
});

const TRACED = { ...JOB, AGENT_OTEL_ENDPOINT: 'https://otlp.example.net/otlp', AGENT_OTEL_HEADERS: 'Authorization=Basic%20abc=,x=1', AGENT_OTEL_TRACES: 'true' };

test('with traces asked for, the agent exports them as children of its run\'s span', () => {
  const caller = { TRACEPARENT: '00-planted', TRACESTATE: 'planted', BETA_TRACING_ENDPOINT: 'http://elsewhere.example', ENABLE_BETA_TRACING_DETAILED: '1' };
  const { env, summary, trace } = telemetryEnvironment({ ...caller, ...TRACED });
  assert.equal(env.OTEL_TRACES_EXPORTER, 'otlp');
  assert.equal(env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA, '1');
  assert.equal(env.TRACEPARENT, agentTrace(JOB).traceparent);
  for (const name of ['TRACESTATE', 'BETA_TRACING_ENDPOINT', 'ENABLE_BETA_TRACING_DETAILED', 'AGENT_OTEL_TRACES', 'AGENT_TRACE_REPOSITORY']) assert.equal(env[name], undefined, name);
  assert.deepEqual(trace, { ids: agentTrace(JOB), endpoint: TRACED.AGENT_OTEL_ENDPOINT, headers: { Authorization: 'Basic abc=', x: '1' } });
  assert.equal(summary, 'Telemetry: metrics, events and traces to otlp.example.net, content off.');
});

test('without an issue number, metrics still go out and the log says there is no trace', () => {
  const { env, summary, trace } = telemetryEnvironment({ ...TRACED, FACTORY_ISSUE: '' });
  assert.equal(env.OTEL_TRACES_EXPORTER, 'none');
  assert.equal(env.TRACEPARENT, undefined);
  assert.equal(trace, null);
  assert.match(summary, /No trace: the issue number, repository or run ID is missing\.$/);
});

test('a mistyped traces setting stops the run instead of leaving traces off unnoticed', () => {
  assert.throws(() => telemetryEnvironment({ ...TRACED, AGENT_OTEL_TRACES: 'yes' }), /AGENT_OTEL_TRACES must be true or false/);
});

test('each role\'s action sets both trace settings itself, so a job\'s environment can\'t, and the hidden-test roles stay off', () => {
  const action = name => fs.readFileSync(new URL(`../../../../actions/${name}/action.yml`, import.meta.url), 'utf8');
  for (const name of ['spec-agent', 'implement', 'review']) assert.match(action(name), /AGENT_OTEL_TRACES: 'true'\n +AGENT_TRACE_REPOSITORY: ''\n/, name);
  for (const name of ['holdout-draft', 'holdout-tests']) assert.match(action(name), /AGENT_OTEL_TRACES: 'false'\n/, name);
  const workflow = name => fs.readFileSync(new URL(`../../../../.github/workflows/${name}.yml`, import.meta.url), 'utf8');
  for (const name of ['spec-agent', 'implementer']) assert.match(workflow(name), /AGENT_OTEL_TRACES: 'true'\n +AGENT_TRACE_REPOSITORY: ''\n/, name);
  for (const name of ['holdout-draft', 'holdout-tests']) assert.match(workflow(name), /AGENT_OTEL_TRACES: 'false'\n/, name);
});
