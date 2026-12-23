// One trace per issue. Every ID is worked out from facts each workflow already has, so nothing has to
// be stored or passed between them, and sending a span again repeats its ID. The IDs are not secret, and
// an agent could forge a span: a trace is never evidence for a gate.

import { createHash } from 'node:crypto';

// Part of every hash. Changing it, or what follows it, puts later spans in a different trace.
const ID_SCHEME = 'factory-trace/v1';

export const id = (bytes, ...parts) =>
  createHash('sha256').update(JSON.stringify([ID_SCHEME, ...parts])).digest('hex').slice(0, bytes * 2);

/** The trace ID and root span ID of an issue in the product repo. GitHub names ignore case, so the IDs do too. */
export function issueTrace(repository, issue) {
  const subject = [repository.toLowerCase(), String(issue)];
  return { traceId: id(16, 'trace', ...subject), rootSpanId: id(8, 'root', ...subject) };
}

/**
 * The trace one agent run belongs to, from the job's environment, or null if there is no issue or run
 * to work it out from. The product repo is AGENT_TRACE_REPOSITORY, or the repo the job runs in. Two runs
 * with the same role in one job, or in a matrix's legs, would share a span ID.
 */
export function agentTrace(env) {
  const repository = env.AGENT_TRACE_REPOSITORY || env.GITHUB_REPOSITORY;
  if (!repository || !env.GITHUB_RUN_ID || !/^[1-9]\d*$/.test(env.FACTORY_ISSUE ?? '')) return null;
  const { traceId, rootSpanId } = issueTrace(repository, env.FACTORY_ISSUE);
  const spanId = id(8, 'agent', (env.GITHUB_REPOSITORY ?? repository).toLowerCase(), env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT || '1', env.GITHUB_JOB ?? '', env.AGENT_ROLE ?? '');
  // 01 is the sampled flag: without it Claude Code would leave its own spans out.
  return { traceId, rootSpanId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
}

const attribute = ([key, value]) => ({ key, value: { stringValue: String(value) } });
const nanoseconds = milliseconds => `${milliseconds}000000`;

/**
 * One span. `from` and `to` are in milliseconds, and `passed` is true, false or null for neither. A failed
 * step carries no reason, because a reason can quote content. Unset attributes are left out.
 */
export const span = ({ traceId, spanId, parentSpanId, name, from, to = from, passed = null, attributes = {} }) => ({
  traceId, spanId, ...(parentSpanId ? { parentSpanId } : {}), name,
  kind: 1, // Internal.
  startTimeUnixNano: nanoseconds(from), endTimeUnixNano: nanoseconds(to),
  attributes: Object.entries(attributes).filter(([, value]) => value).map(attribute),
  ...(passed === null ? {} : { status: { code: passed ? 1 : 2 } }),
});

/** The OTLP/JSON body that holds `spans`. */
export const spanBody = spans => ({
  resourceSpans: [{
    resource: { attributes: Object.entries({ 'service.name': 'factory', 'claude.origin': 'factory' }).map(attribute) },
    scopeSpans: [{ scope: { name: 'factory-harness' }, spans }],
  }],
});

/**
 * The body for an agent run: its span, and the issue's root span so the run has a parent. Every run
 * sends the root again, starting when that run did. `attributes` is an object.
 */
export function agentSpans({ trace, issue, role, startedAt, endedAt, passed, attributes }) {
  const { traceId, rootSpanId, spanId } = trace;
  return spanBody([
    span({ traceId, spanId: rootSpanId, name: `issue ${issue}`, from: startedAt, attributes: { 'factory.issue': issue } }),
    span({ traceId, spanId, parentSpanId: rootSpanId, name: `agent ${role || 'run'}`, from: startedAt, to: endedAt, passed, attributes }),
  ]);
}

/**
 * Sends spans and returns a line for the log. Never throws and never fails the job: a trace is only
 * for looking at. The line holds no header and no response text, which could repeat one.
 */
export async function sendSpans({ endpoint, headers, body, timeout = 10_000 }) {
  try {
    const response = await fetch(`${endpoint.replace(/\/+$/, '')}/v1/traces`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      // A redirect could take the header to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
    });
    await response.body?.cancel();
    return response.ok
      ? `Sent spans to trace ${body.resourceSpans[0].scopeSpans[0].spans[0].traceId}.`
      : `::warning::The spans were refused with HTTP status ${response.status}. Check that the telemetry token can write traces: Claude Code's own spans are refused with no message.`;
  } catch (error) {
    return `::warning::The spans could not be sent (${error.cause?.code ?? error.name}).`;
  }
}
