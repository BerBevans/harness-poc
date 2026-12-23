// A stand-in OTLP/HTTP collector for the Run-agent check's telemetry job, so the export is proved
// without a real backend. Claude Code's bodies are protobuf, but strings and IDs are stored in it verbatim,
// so searching the raw bytes is enough to find them and to prove a canary word is absent.
//
// node otlp-receiver.mjs serve <record file>   records each request; writes <record file>.ready when listening
// node otlp-receiver.mjs check <record file>   checks the record; needs EXPECTED_AUTHORIZATION, CANARY and
//                                              EXPECTED_TEXT (strings every run must send, one per line),
//                                              EXPECTED_SPANS (span names, the same way), PLANTED_TRACE_ID
//                                              and the job's FACTORY_ISSUE and AGENT_ROLE for its trace

import fs from 'node:fs';
import http from 'node:http';
import { agentTrace } from '../../plugins/factory-harness/ci/trace.mjs';

const [mode, recordFile] = process.argv.slice(2);
const PORT = 4318;

if (mode === 'serve') {
  http.createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      const entry = { path: request.url, authorization: request.headers.authorization ?? '', type: request.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('base64') };
      fs.appendFileSync(recordFile, `${JSON.stringify(entry)}\n`);
      response.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
    });
  }).listen(PORT, '127.0.0.1', () => fs.writeFileSync(`${recordFile}.ready`, ''));
} else if (mode === 'check') {
  const fail = message => { console.log(`::error::${message}`); process.exit(1); };
  const requests = fs.existsSync(recordFile)
    ? fs.readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  const paths = requests.map(request => request.path);
  // Unexpected paths first: a redirect to a beta endpoint also leaves a signal missing, and this
  // names the cause.
  const unexpected = paths.filter(path => !['/v1/metrics', '/v1/logs', '/v1/traces'].includes(path));
  if (unexpected.length > 0) fail(`Requests reached ${[...new Set(unexpected)].join(', ')}, so a beta export is on. run-agent must allow only metrics, logs and traces.`);
  for (const signal of ['/v1/metrics', '/v1/logs', '/v1/traces']) {
    if (!paths.includes(signal)) fail(`No request reached ${signal}. Requests seen: ${paths.join(', ') || 'none'}.`);
  }
  if (requests.some(request => request.authorization !== process.env.EXPECTED_AUTHORIZATION)) {
    fail('A request arrived without the expected Authorization header.');
  }
  const bodies = requests.map(request => Buffer.from(request.body, 'base64').toString('latin1'));
  for (const text of process.env.EXPECTED_TEXT.split('\n').filter(Boolean)) {
    if (!bodies.some(body => body.includes(text))) fail(`No request carried "${text}".`);
  }
  const leaks = paths.filter((_, i) => bodies[i].includes(process.env.CANARY));
  if (leaks.length > 0) fail(`The canary word was exported to ${[...new Set(leaks)].join(', ')}, so content is getting out.`);

  // The run's own span is JSON with hex IDs; Claude Code's are protobuf with the same IDs as bytes.
  const trace = agentTrace(process.env);
  if (!trace) fail('The check has no issue or run to work the trace out from.');
  const isJson = i => requests[i].type.includes('json');
  const traces = paths.flatMap((path, i) => (path === '/v1/traces' ? [i] : []));
  if (!traces.some(i => isJson(i) && bodies[i].includes(trace.spanId) && bodies[i].includes(trace.rootSpanId))) fail('The run\'s own span never arrived.');
  const bytes = hex => Buffer.from(hex, 'hex').toString('latin1');
  const claude = traces.filter(i => !isJson(i)).map(i => bodies[i]);
  if (!claude.some(body => body.includes(bytes(trace.spanId)))) fail(`None of Claude Code's ${claude.length} trace requests joined the run's span.`);
  if (claude.some(body => !body.includes(bytes(trace.traceId)) || body.includes(bytes(process.env.PLANTED_TRACE_ID)))) fail('Claude Code sent spans outside the issue\'s trace, or joined the planted one.');
  // Looked for in the spans only: an event's name can contain a span's.
  for (const name of process.env.EXPECTED_SPANS.split('\n').filter(Boolean)) {
    if (!claude.some(body => body.includes(name))) fail(`No ${name} span arrived, so nothing shows that kind of span holds no content.`);
  }
  console.log(`${requests.length} OTLP requests: ${[...new Set(paths)].join(', ')}, with the header and attributes, nothing else and no prompt or response content.`);
} else {
  throw new Error('Usage: otlp-receiver.mjs serve|check <record file>');
}
