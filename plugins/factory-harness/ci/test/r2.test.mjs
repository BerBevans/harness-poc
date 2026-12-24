// The R2 requests and object names. What is stored, and from which job, is in seal-transcript.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { putTranscript, R2_SETTINGS, signV4, transcriptKey } from '../lib/r2.mjs';

const settings = {
  R2_ENDPOINT: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
  R2_BUCKET_NAME: 'harness-transcripts',
  R2_ACCESS_KEY_ID: 'a'.repeat(32),
  R2_SECRET_ACCESS_KEY: 'b'.repeat(64),
};
const run = { GITHUB_REPOSITORY: 'owner/house-todo-list', GITHUB_RUN_ID: '48854295686', GITHUB_RUN_ATTEMPT: '2', AGENT_ROLE: 'implement', FACTORY_ISSUE: '133' };
const key = 'house-todo-list/issue-133/48854295686-2-implement.jsonl.gz';

test('signs as AWS documents it: the published GET Object example', () => {
  const headers = signV4({
    method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', headers: { Range: 'bytes=0-9' },
    payloadHash: crypto.createHash('sha256').update('').digest('hex'), region: 'us-east-1', service: 's3',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(headers.authorization, 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, '
    + 'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(headers.host, undefined, 'fetch sets the host itself');
});

test('the key names the repo, issue, run, attempt and role, and nothing else', () => {
  assert.equal(transcriptKey(run), 'house-todo-list/issue-133/48854295686-2-implement.jsonl.gz');
  assert.equal(transcriptKey({ ...run, FACTORY_ISSUE: '' }), 'house-todo-list/no-issue/48854295686-2-implement.jsonl.gz');
  assert.throws(() => transcriptKey({ ...run, AGENT_ROLE: '../x' }), /AGENT_ROLE/);
  assert.throws(() => transcriptKey({ ...run, GITHUB_RUN_ID: '' }), /GITHUB_RUN_ID/);
});

test('puts the transcript with a signed request, path style and with a timeout', async () => {
  const calls = [];
  const body = Buffer.from('gzipped');
  await putTranscript({ env: settings, key, body, fetchImpl: async (url, init) => { calls.push({ url, init }); return new Response(''); } });
  const [{ url, init }] = calls;
  assert.equal(url, `${settings.R2_ENDPOINT}/harness-transcripts/${key}`);
  assert.deepEqual([init.method, init.body, init.headers['content-type']], ['PUT', body, 'application/gzip']);
  assert.equal(init.headers['x-amz-content-sha256'], crypto.createHash('sha256').update(body).digest('hex'));
  assert.match(init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=a{32}\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.ok(init.signal, 'the upload has a timeout');
});

test('a refusal names the status and code, a bad endpoint is refused, and neither shows a setting', async () => {
  const refused = async () => new Response('<Error><Code>AccessDenied</Code><Message>x</Message></Error>', { status: 403 });
  await assert.rejects(putTranscript({ env: settings, key, body: Buffer.from('x'), fetchImpl: refused }), { message: 'R2 answered 403 AccessDenied' });
  const bad = { ...settings, R2_ENDPOINT: 'https://x.r2.cloudflarestorage.com/harness-transcripts' };
  await assert.rejects(putTranscript({ env: bad, key, body: Buffer.from('x'), fetchImpl: refused }), error => {
    assert.match(error.message, /R2_ENDPOINT must be/);
    return R2_SETTINGS.every(name => !error.message.includes(bad[name]));
  });
});
