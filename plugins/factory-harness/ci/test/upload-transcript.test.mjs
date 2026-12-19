import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { keepTranscript, R2_SETTINGS, signV4, transcriptKey } from '../upload-transcript.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const settings = {
  R2_ENDPOINT: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
  R2_BUCKET_NAME: 'harness-transcripts',
  R2_ACCESS_KEY_ID: 'a'.repeat(32),
  R2_SECRET_ACCESS_KEY: 'b'.repeat(64),
};
const run = { GITHUB_REPOSITORY: 'owner/house-todo-list', GITHUB_RUN_ID: '48854295686', GITHUB_RUN_ATTEMPT: '2', AGENT_ROLE: 'implement', FACTORY_ISSUE: '133' };

const transcript = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, '{"type":"system","subtype":"init"}\n{"type":"result"}\n');
  return file;
};
const answering = (status, text = '') => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return { ok: status < 300, status, text: async () => text };
  };
  return { calls, fetchImpl };
};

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

test('uploads the gzipped transcript with a signed PUT, path style', async t => {
  const file = transcript(t);
  const { calls, fetchImpl } = answering(200);
  const result = await keepTranscript({ env: { ...settings, ...run }, transcriptFile: file, fetchImpl });
  assert.deepEqual([result.kept, result.key], [true, 'house-todo-list/issue-133/48854295686-2-implement.jsonl.gz']);
  assert.match(result.lines[0], /^Kept the transcript as house-todo-list\/issue-133\/48854295686-2-implement\.jsonl\.gz \(\d+ bytes compressed\)\.$/);
  const [{ url, init }] = calls;
  assert.equal(url, `${settings.R2_ENDPOINT}/harness-transcripts/${result.key}`);
  assert.equal(init.method, 'PUT');
  assert.equal(zlib.gunzipSync(init.body).toString(), fs.readFileSync(file, 'utf8'));
  assert.equal(init.headers['x-amz-content-sha256'], crypto.createHash('sha256').update(init.body).digest('hex'));
  assert.match(init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=a{32}\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
  assert.ok(init.signal, 'the upload has a timeout');
});

test('with no R2 settings, keeps nothing and says so in a notice', async t => {
  const { calls, fetchImpl } = answering(200);
  const result = await keepTranscript({ env: run, transcriptFile: transcript(t), fetchImpl });
  assert.deepEqual([result.kept, calls.length], [false, 0]);
  assert.match(result.lines[0], /^::notice::No R2 settings/);
});

test('with some R2 settings missing, warns and names them', async t => {
  const { calls, fetchImpl } = answering(200);
  const result = await keepTranscript({ env: { ...settings, R2_SECRET_ACCESS_KEY: '', ...run }, transcriptFile: transcript(t), fetchImpl });
  assert.deepEqual([result.kept, calls.length], [false, 0]);
  assert.equal(result.lines[0], '::warning::The transcript wasn\'t kept: R2_SECRET_ACCESS_KEY not set.');
});

test('a run that left no transcript gets a notice, not a warning', async () => {
  const { calls, fetchImpl } = answering(200);
  const result = await keepTranscript({ env: { ...settings, ...run }, transcriptFile: '/nonexistent/transcript.jsonl', fetchImpl });
  assert.deepEqual([result.kept, calls.length], [false, 0]);
  assert.match(result.lines[0], /^::notice::The agent left no transcript/);
});

test('a refused upload warns with the status and code, and never the settings', async t => {
  const { fetchImpl } = answering(403, '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>');
  const result = await keepTranscript({ env: { ...settings, ...run }, transcriptFile: transcript(t), fetchImpl });
  assert.equal(result.kept, false);
  assert.equal(result.lines[0], '::warning::The transcript (house-todo-list/issue-133/48854295686-2-implement.jsonl.gz) wasn\'t kept: R2 answered 403 AccessDenied.');
  for (const name of R2_SETTINGS) assert.ok(!result.lines[0].includes(settings[name].replace('https://', '')), name);
});

test('a network failure or a bad endpoint warns instead of failing the job', async t => {
  const failing = async () => { throw new TypeError('fetch failed'); };
  const down = await keepTranscript({ env: { ...settings, ...run }, transcriptFile: transcript(t), fetchImpl: failing });
  assert.match(down.lines[0], /^::warning::.*wasn't kept: fetch failed\.$/);
  const bad = await keepTranscript({ env: { ...settings, R2_ENDPOINT: 'https://x.r2.cloudflarestorage.com/harness-transcripts', ...run }, transcriptFile: transcript(t), fetchImpl: failing });
  assert.match(bad.lines[0], /^::warning::.*R2_ENDPOINT must be/);
});

for (const [action, posters] of [['spec-agent', ['Check and post the round']], ['implement', ['Check the run and plan what to post', 'Post the run']], ['review', ['Check and keep the findings']]]) {
  test(`${action}: the steps that post the run get the transcript's key and whether it was kept`, () => {
    const text = fs.readFileSync(path.join(ROOT, 'actions', action, 'action.yml'), 'utf8');
    const steps = text.split(/\n    - /).slice(1);
    for (const name of posters) {
      const step = steps.find(s => s.startsWith(`name: ${name}\n`));
      assert.ok(step, name);
      assert.match(step, /^ {8}TRANSCRIPT_KEPT: \$\{\{ steps\.transcript\.outputs\.kept \}\}$/m, name);
      assert.match(step, /^ {8}TRANSCRIPT_KEY: \$\{\{ steps\.transcript\.outputs\.key \}\}$/m, name);
    }
  });
}

for (const [action, agentStep] of [['spec-agent', 'Run the spec agent'], ['implement', 'Run the implementer'], ['review', 'Run the reviewer'], ['holdout-draft', 'Run the holdout drafter'], ['holdout-tests', 'Run the holdout tester']]) {
  test(`${action}: only the upload step, after the agent and whatever it did, sees the R2 inputs`, () => {
    const text = fs.readFileSync(path.join(ROOT, 'actions', action, 'action.yml'), 'utf8');
    const steps = text.split(/\n    - /).slice(1).map(step => ({ name: (step.match(/^(?:name|uses): (.+)$/m) ?? [])[1], step }));
    const using = steps.filter(({ step }) => /inputs\.r2-/.test(step)).map(({ name }) => name);
    assert.deepEqual(using, ['Keep the transcript']);
    const names = steps.map(({ name }) => name);
    assert.ok(names.indexOf('Keep the transcript') > names.indexOf(agentStep), 'after the agent');
    const upload = steps.find(({ name }) => name === 'Keep the transcript').step;
    assert.match(upload, /if: always\(\) && steps\.agent\.outcome != 'skipped'/);
    assert.match(upload, /continue-on-error: true/, 'a failed upload must not skip the steps that post the run');
    for (const name of R2_SETTINGS) assert.match(upload, new RegExp(`${name}: \\$\\{\\{ inputs\\.r2-`), name);
    assert.match(upload, /upload-transcript\.mjs" "\$RUNNER_TEMP\/agent\/transcript\.jsonl"/);
    const role = steps.find(({ name }) => name === agentStep).step.match(/AGENT_ROLE: (\S+)/)[1];
    // The implement action names the run kind, implement or fix, so a fix run's key says so.
    const keyRole = action === 'implement' ? '\\$\\{\\{ inputs\\.mode \\}\\}' : role;
    assert.match(upload, new RegExp(`AGENT_ROLE: ${keyRole}\\n`), 'the agent\'s role, or the run kind');
  });
}
