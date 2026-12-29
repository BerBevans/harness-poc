// Posts a spec agent round: checks the agent's files, then replaces the issue body with the spec and
// comments, using the spec App's token. The agent never holds a GitHub token, so this script is the
// only thing that writes to the issue, and it posts nothing it hasn't checked.
//
// The owner's original request is kept below the spec in a collapsed section. This script carries
// it from round to round; the agent never writes it, so a round can't rewrite what was asked.
//
// Usage: node spec-post.mjs <run folder>
// Environment: AGENT_OUTCOME (the agent step's outcome), WITHHELD (from pack-files.mjs, when the agent
// ran in another job: a reason in WITHHELD below, or none), ISSUE_NUMBER, SIZE_APPROVED (true when the
// owner approved the issue's size), SECRET_VALUES (one per line:
// the Claude token, then the OTLP headers or an empty line; empty in a job that doesn't hold them, which
// leaves the scan by shape), TRANSCRIPT_KEPT and TRANSCRIPT_KEY (the
// Encrypt the transcript step's outputs), GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (the App's, issues write),
// GITHUB_OUTPUT, which gets outcome=<the outcome> once the round is posted.

import fs from 'node:fs';
import { getJson, runIfMain } from './lib/pull-request.mjs';
import { LIMIT, SPEC_AIM } from './pr-size.mjs';
import { composeBody as composeIssueBody, END, START } from './lib/spec-body.mjs';
import { withTranscriptNote } from './lib/transcript.mjs';
import { MAX_FILE_BYTES, readUntrusted } from './lib/untrusted-file.mjs';

export const OUTCOMES = ['questions', 'complete', 'split'];
export const AGENT_FILES = ['input.md', 'spec.md', 'comment.md', 'outcome.json'];
/** Why the agent's job handed no files over, with the problem the issue comment gives. */
export const WITHHELD = {
  secret: 'its output looked like it held a secret, so nothing was posted',
  empty: 'it didn\'t write spec.md, comment.md or outcome.json',
  unusable: 'it wrote a file it shouldn\'t have, or one that can\'t be used, as the agent job\'s log says',
  lost: 'its files weren\'t handed over',
};
const MAX_SPEC = 50000;
const MAX_COMMENT = 4000;
const MAX_ISSUE_BODY = 65536;
// The PR size target. A spec estimated above it can't be complete: it must be split instead. When the
// owner approved the issue's size, the PR size limit takes its place.
export const MAX_COMPLETE_LINES = SPEC_AIM;
export const MAX_APPROVED_LINES = LIMIT;

// Shapes of common credentials, for secrets whose values this step doesn't know.
const SECRET_SHAPES = [
  ['a GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{20,})/],
  ['an Anthropic key or token', /\bsk-ant-[\w-]{20,}/],
  ['a private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['an AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['a Grafana Cloud token', /\bglc_[A-Za-z0-9+/=_-]{20,}/],
  // Base64 after Basic, with a digit, + or / in it, so prose such as "Basic authentication" passes.
  ['a Basic auth header', /\bBasic(%20|\s+)(?=[A-Za-z0-9+/]*[0-9+/])[A-Za-z0-9+/]{16,}={0,2}/],
];

/** What in the text looks like a secret: a known value, or a credential's shape. */
export function findSecrets(text, secretValues) {
  const found = secretValues.filter(value => value.length >= 8 && text.includes(value)).map(() => 'a secret value');
  return [...found, ...SECRET_SHAPES.filter(([, shape]) => shape.test(text)).map(([name]) => name)];
}

/**
 * The secret values to look for: each line of SECRET_VALUES, plus, for an OTLP headers line
 * (name=value pairs, comma-separated, URL-encoded), each header value, its credential without the
 * scheme and, when that is Base64 of user:password, the decoded pair and the password.
 */
export function knownSecrets(raw) {
  const values = new Set();
  for (const line of String(raw ?? '').split('\n').map(value => value.trim()).filter(Boolean)) {
    values.add(line);
    for (const pair of line.split(',')) {
      const equals = pair.indexOf('=');
      if (equals < 0) continue;
      let value;
      try {
        value = decodeURIComponent(pair.slice(equals + 1)).trim();
      } catch {
        continue;
      }
      const credential = value.replace(/^(Basic|Bearer)\s+/i, '');
      values.add(value).add(credential);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(credential)) continue;
      const decoded = Buffer.from(credential, 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon > 0 && /^[\x20-\x7e]+$/.test(decoded)) values.add(decoded).add(decoded.slice(colon + 1));
    }
  }
  return [...values];
}

/** Reads and checks the agent's files. Returns { problem } or { outcome, estimatedLines, spec, comment }. */
export function readOutputs(dir, secretValues, { sizeApproved = false } = {}) {
  const present = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  const extra = present.filter(name => !AGENT_FILES.includes(name));
  // Problems never quote what the agent wrote: they're posted without the secret scan.
  if (extra.length > 0) return { problem: `it wrote ${extra.length} file${extra.length === 1 ? '' : 's'} it shouldn't have` };
  const missing = AGENT_FILES.slice(1).filter(name => !present.includes(name));
  if (missing.length > 0) return { problem: `it didn't write ${missing.join(', ')}` };

  const files = {};
  for (const name of AGENT_FILES.slice(1)) {
    try {
      files[name] = readUntrusted(dir, name);
    } catch {
      return { problem: `${name} isn't a plain file under ${MAX_FILE_BYTES / 1024} KiB` };
    }
  }
  let parsed;
  try {
    parsed = JSON.parse(files['outcome.json']);
  } catch {
    return { problem: 'outcome.json isn\'t valid JSON' };
  }
  if (!OUTCOMES.includes(parsed?.outcome)) return { problem: `the outcome isn't one of ${OUTCOMES.join(', ')}` };
  if (!Number.isInteger(parsed.estimatedLines) || parsed.estimatedLines < 0) return { problem: 'the size estimate isn\'t a whole number' };
  const maxComplete = sizeApproved ? MAX_APPROVED_LINES : MAX_COMPLETE_LINES;
  if (parsed.outcome === 'complete' && parsed.estimatedLines > maxComplete) {
    const over = sizeApproved ? `the ${maxComplete}-line limit the owner approved` : `the ${maxComplete}-line aim`;
    return { problem: `it marked the spec complete at about ${parsed.estimatedLines} lines, over ${over}, so the outcome must be split` };
  }

  const spec = files['spec.md'].trim();
  const comment = files['comment.md'].trim();
  if (!spec || spec.length > MAX_SPEC) return { problem: `the spec is empty or over ${MAX_SPEC} characters` };
  if (!comment || comment.length > MAX_COMMENT) return { problem: `the comment is empty or over ${MAX_COMMENT} characters` };
  if (spec.includes(START) || spec.includes(END)) return { problem: 'the spec contains the original request markers' };

  const secrets = findSecrets(`${spec}\n${comment}\n${files['outcome.json']}`, secretValues);
  if (secrets.length > 0) return { problem: `its output looked like it held ${[...new Set(secrets)].join(' and ')}, so nothing was posted` };
  return { outcome: parsed.outcome, estimatedLines: parsed.estimatedLines, spec, comment };
}

/** The original request: the marked section of the current body, or the whole body on the first round. */
export function originalRequest(currentBody) {
  const body = currentBody ?? '';
  const start = body.indexOf(START);
  const end = body.indexOf(END, start);
  if (start >= 0 && end > start) return body.slice(start + START.length, end).trim();
  return body.trim();
}

export const composeBody = (spec, currentBody) =>
  composeIssueBody(spec, originalRequest(currentBody) || '(The issue had no description.)');

export const failureComment = (problem, env = {}) => withTranscriptNote(
  `The spec agent's round didn't finish: ${problem}. The issue body is unchanged. ` +
  'Comment again to start another round, or check the workflow run.', env);

async function send(method, url, token, body, fetchImpl) {
  const response = await fetchImpl(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status} for ${method} ${url}.`);
}

function roundResult({ dir, env, secretValues }) {
  if (env.AGENT_OUTCOME !== 'success') return { problem: 'the agent didn\'t run, failed, was cancelled, timed out or reached its turn cap' };
  // The workflow always sets it. The default is left from when one job did both. Any other unknown answer is lost work.
  const withheld = env.WITHHELD ?? 'none';
  if (withheld !== 'none') return { problem: Object.hasOwn(WITHHELD, withheld) ? WITHHELD[withheld] : WITHHELD.lost };
  return readOutputs(dir, secretValues, { sizeApproved: env.SIZE_APPROVED === 'true' });
}

/** Checks and posts the round. Resolves to { passed, lines }, and writes the outcome to GITHUB_OUTPUT once it's posted. */
export async function run({ dir, env, fetchImpl = fetch }) {
  if (!/^\d+$/.test(env.ISSUE_NUMBER ?? '')) throw new Error(`ISSUE_NUMBER must be an issue number, not "${env.ISSUE_NUMBER}".`);
  const issueUrl = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/issues/${env.ISSUE_NUMBER}`;
  const secretValues = knownSecrets(env.SECRET_VALUES);
  const result = roundResult({ dir, env, secretValues });

  if (result.problem) {
    await send('POST', `${issueUrl}/comments`, env.GITHUB_TOKEN, { body: failureComment(result.problem, env) }, fetchImpl);
    return { passed: false, lines: [`::error::Nothing posted but a failure comment: ${result.problem}.`] };
  }

  const issue = await getJson(issueUrl, env.GITHUB_TOKEN, fetchImpl);
  const body = composeBody(result.spec, issue.body);
  if (body.length > MAX_ISSUE_BODY) {
    const problem = `the spec and the original request together are over GitHub's ${MAX_ISSUE_BODY}-character limit for an issue body`;
    await send('POST', `${issueUrl}/comments`, env.GITHUB_TOKEN, { body: failureComment(problem, env) }, fetchImpl);
    return { passed: false, lines: [`::error::Nothing posted but a failure comment: ${problem}.`] };
  }
  await send('PATCH', issueUrl, env.GITHUB_TOKEN, { body }, fetchImpl);
  await send('POST', `${issueUrl}/comments`, env.GITHUB_TOKEN, { body: result.comment }, fetchImpl);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `outcome=${result.outcome}\n`);
  return { passed: true, lines: [`Posted the spec and a comment: ${result.outcome}, about ${result.estimatedLines} lines.`] };
}

await runIfMain(import.meta.url, env => {
  const [dir] = process.argv.slice(2);
  if (!dir) throw new Error('Usage: spec-post.mjs <run folder>');
  return run({ dir, env });
});
