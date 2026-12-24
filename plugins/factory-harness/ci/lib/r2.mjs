// Talks to the private R2 bucket that holds agent transcripts, through R2's S3 API with AWS Signature
// Version 4, and names the objects in it. R2 has no write-only permission, so whoever holds an upload
// token can read every transcript: only the keep-transcript action, in a job with no agent, is given one.
// Its errors name settings or a status, never the endpoint, the bucket or a key.

import crypto from 'node:crypto';

export const R2_SETTINGS = ['R2_ENDPOINT', 'R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
const TIMEOUT_MS = 60_000;
const NAME = /^[A-Za-z0-9._-]+$/;

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const encode = text => encodeURIComponent(text).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * Signs a request with AWS Signature Version 4. `path` must already be URI-encoded. Signs host,
 * x-amz-content-sha256, x-amz-date and any `headers` given. Returns the headers to send, host left out.
 */
export function signV4({ method, host, path, query = {}, headers = {}, payloadHash, region, service, accessKeyId, secretAccessKey, now = new Date() }) {
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const signed = { ...Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value).trim()])), host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(signed).sort();
  const canonicalQuery = Object.keys(query).sort().map(name => `${encode(name)}=${encode(query[name])}`).join('&');
  const canonicalRequest = [method, path, canonicalQuery, ...names.map(name => `${name}:${signed[name]}`), '', names.join(';'), payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonicalRequest)].join('\n');
  const key = ['aws4_request', service, region, date].reduceRight((k, part) => hmac(k, part), `AWS4${secretAccessKey}`);
  const signature = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');
  const { host: _, ...sent } = signed;
  return { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` };
}

/** A signed request to the bucket in path style: the object `key`, or the bucket itself when it's empty. */
export function r2Request({ settings, method, key = '', query = {}, body = Buffer.alloc(0), now }) {
  const endpoint = new URL(settings.R2_ENDPOINT);
  if (endpoint.protocol !== 'https:' || endpoint.pathname !== '/' || endpoint.search) {
    throw new Error('R2_ENDPOINT must be https://<account id>.r2.cloudflarestorage.com, with no bucket or path.');
  }
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(settings.R2_BUCKET_NAME)) throw new Error('R2_BUCKET_NAME isn\'t a bucket name.');
  const path = `/${settings.R2_BUCKET_NAME}${key ? `/${key}` : ''}`;
  const headers = signV4({
    method, host: endpoint.host, path, query, payloadHash: sha256(body), region: 'auto', service: 's3',
    accessKeyId: settings.R2_ACCESS_KEY_ID, secretAccessKey: settings.R2_SECRET_ACCESS_KEY, now,
  });
  const search = new URLSearchParams(query).toString();
  return { url: `${endpoint.origin}${path}${search ? `?${search}` : ''}`, init: { method, headers, body: method === 'GET' ? undefined : body } };
}

/** The object key: repo name, issue, run id, attempt and role, all checked so the key needs no encoding. */
export function transcriptKey(env) {
  const repo = String(env.GITHUB_REPOSITORY ?? '').split('/')[1] ?? '';
  const issue = /^\d+$/.test(env.FACTORY_ISSUE ?? '') ? `issue-${env.FACTORY_ISSUE}` : 'no-issue';
  const run = `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`;
  if (!NAME.test(repo) || !/^\d+-\d+$/.test(run) || !/^[a-z-]+$/.test(env.AGENT_ROLE ?? '')) {
    throw new Error('GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT and AGENT_ROLE must be set to name the transcript.');
  }
  return `${repo}/${issue}/${run}-${env.AGENT_ROLE}.jsonl.gz`;
}

/** Puts an already gzipped transcript in the bucket. Throws if R2 refuses it. */
export async function putTranscript({ env, key, body, fetchImpl = fetch, now }) {
  const { url, init } = r2Request({ settings: env, method: 'PUT', key, body, now });
  init.headers['content-type'] = 'application/gzip';
  const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (response.ok) return;
  const code = /<Code>([A-Za-z]+)<\/Code>/.exec(await response.text())?.[1];
  throw new Error(`R2 answered ${response.status}${code ? ` ${code}` : ''}`);
}
