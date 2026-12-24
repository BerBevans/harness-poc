// The encrypted handover of a transcript: sealed in the agent's job, stored by a job of its own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { belongsToRun, keepSealed } from '../keep-transcript.mjs';
import { seal, unseal } from '../lib/seal.mjs';
import { transcriptNote } from '../lib/transcript.mjs';
import { sealTranscript } from '../seal-transcript.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const pair = bits => crypto.generateKeyPairSync('rsa', { modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const { publicKey, privateKey } = pair(3072);
const TEXT = '{"type":"system","subtype":"init"}\n{"type":"result","result":"the hidden words"}\n';
const KEY = 'house-todo-list/issue-133/48854295686-1-reviewer.jsonl.gz';
const agentJob = { TRANSCRIPT_PUBLIC_KEY: publicKey, GITHUB_REPOSITORY: 'owner/house-todo-list', GITHUB_RUN_ID: '48854295686', GITHUB_RUN_ATTEMPT: '1', AGENT_ROLE: 'reviewer', FACTORY_ISSUE: '133' };
const keepJob = {
  TRANSCRIPT_PRIVATE_KEY: privateKey, AGENT_ROLE: 'reviewer', ARTIFACT_NAME: 'sealed-transcript-reviewer', GITHUB_TOKEN: 'token',
  GITHUB_API_URL: 'https://api.github.com', GITHUB_REPOSITORY: 'owner/house-todo-list', GITHUB_RUN_ID: '48854295686',
  R2_ENDPOINT: 'https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com', R2_BUCKET_NAME: 'harness-transcripts', R2_ACCESS_KEY_ID: 'a'.repeat(32), R2_SECRET_ACCESS_KEY: 'b'.repeat(64),
};

function files(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seal-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const transcriptFile = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(transcriptFile, TEXT);
  return { transcriptFile, sealedFile: path.join(dir, 'sealed', 'transcript.sealed') };
}

/** Answers R2 and GitHub, and records each call as "METHOD url". */
function services({ r2 = 200, remove = 204, artifacts = [{ id: 7, name: 'sealed-transcript-reviewer' }, { id: 8, name: 'review-pr-1' }] } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ call: `${init.method} ${url}`, body: init.body });
    if (init.method === 'PUT') return new Response('', { status: r2 });
    if (init.method === 'DELETE') return new Response(null, { status: remove });
    return Response.json({ artifacts });
  };
  return { calls, fetchImpl };
}

test('a transcript sealed in one job is stored by the other under its key, and the artifact is deleted', async t => {
  const { transcriptFile, sealedFile } = files(t);
  assert.deepEqual(sealTranscript({ env: agentJob, transcriptFile, sealedFile }).kept, 'sealed');
  const { calls, fetchImpl } = services();
  const result = await keepSealed({ env: keepJob, sealedFile, fetchImpl });
  assert.deepEqual(result, { kept: true, lines: [`Kept the transcript as ${KEY}.`, 'Deleted the encrypted artifact.'] });
  assert.equal(zlib.gunzipSync(calls[0].body).toString(), TEXT);
  assert.deepEqual(calls.map(({ call }) => call), [
    `PUT ${keepJob.R2_ENDPOINT}/harness-transcripts/${KEY}`,
    'GET https://api.github.com/repos/owner/house-todo-list/actions/runs/48854295686/artifacts?name=sealed-transcript-reviewer',
    'DELETE https://api.github.com/repos/owner/house-todo-list/actions/artifacts/7',
  ]);
});

test('nothing of the transcript, plain or gzipped, can be read in the sealed file', t => {
  const { transcriptFile, sealedFile } = files(t);
  sealTranscript({ env: agentJob, transcriptFile, sealedFile });
  const sealed = fs.readFileSync(sealedFile);
  assert.ok(!sealed.includes('hidden words'));
  assert.equal(sealed.indexOf(zlib.gzipSync(TEXT).subarray(10, 40)), -1);
});

for (const [why, key] of [['no key', ''], ['a key that isn\'t one', 'nonsense'], ['a short key', pair(2048).publicKey], ['the private key by mistake', privateKey]]) {
  test(`with ${why}, no file is left to upload, not even one that was there before`, t => {
    const { transcriptFile, sealedFile } = files(t);
    fs.mkdirSync(path.dirname(sealedFile));
    fs.writeFileSync(sealedFile, TEXT);
    const result = sealTranscript({ env: { ...agentJob, TRANSCRIPT_PUBLIC_KEY: key }, transcriptFile, sealedFile });
    assert.equal(result.kept, 'false');
    assert.ok(!fs.existsSync(sealedFile));
    assert.ok(!key || !result.lines.join('').includes(key));
  });
}

test('a changed byte, a changed object key or another private key all fail to open', () => {
  const sealed = seal({ data: Buffer.from(TEXT), objectKey: KEY, publicKey });
  assert.equal(unseal({ sealed, privateKey }).data.toString(), TEXT);
  const flipped = Buffer.from(sealed);
  flipped[flipped.length - 1] ^= 1;
  const renamed = Buffer.from(sealed.toString('latin1').replace('issue-133', 'issue-134'), 'latin1');
  for (const [file, key] of [[flipped, privateKey], [renamed, privateKey], [sealed, pair(3072).privateKey], [Buffer.from('plain'), privateKey]]) {
    assert.throws(() => unseal({ sealed: file, privateKey: key }), /doesn't open with this private key, or it was changed/);
  }
});

test('a sealed file that names another run, repo or role is refused, but any attempt of this run is not', async t => {
  assert.ok(belongsToRun(KEY, keepJob));
  assert.ok(belongsToRun(KEY.replace('-1-', '-2-'), keepJob));
  for (const objectKey of [KEY.replace('48854295686', '48854295687'), KEY.replace('house-todo-list', 'other'), KEY.replace('reviewer', 'spec'), `../${KEY}`]) {
    const { sealedFile } = files(t);
    fs.mkdirSync(path.dirname(sealedFile));
    fs.writeFileSync(sealedFile, seal({ data: Buffer.from(TEXT), objectKey, publicKey }));
    const { calls, fetchImpl } = services();
    const result = await keepSealed({ env: keepJob, sealedFile, fetchImpl });
    assert.match(result.lines[0], /^::warning::.*isn't one for this run and role/, objectKey);
    assert.equal(calls.length, 0, objectKey);
  }
});

test('when R2 refuses it, the artifact is left for another try and no secret is printed', async t => {
  const { transcriptFile, sealedFile } = files(t);
  sealTranscript({ env: agentJob, transcriptFile, sealedFile });
  const { calls, fetchImpl } = services({ r2: 403 });
  const result = await keepSealed({ env: keepJob, sealedFile, fetchImpl });
  assert.equal(result.kept, false);
  assert.match(result.lines[0], /^::warning::The transcript wasn't kept: R2 answered 403\./);
  assert.deepEqual(calls.map(({ call }) => call.split(' ')[0]), ['PUT']);
  const unset = await keepSealed({ env: { ...keepJob, TRANSCRIPT_PRIVATE_KEY: '', R2_BUCKET_NAME: '' }, sealedFile, fetchImpl });
  assert.match(unset.lines[0], /TRANSCRIPT_PRIVATE_KEY, R2_BUCKET_NAME not set/);
});

test('an artifact that can\'t be deleted, or found, warns that it is still public', async t => {
  const { transcriptFile, sealedFile } = files(t);
  sealTranscript({ env: agentJob, transcriptFile, sealedFile });
  for (const [answers, why] of [[{ remove: 403 }, 'GitHub answered 403'], [{ artifacts: [] }, 'GitHub lists no such artifact']]) {
    const result = await keepSealed({ env: keepJob, sealedFile, fetchImpl: services(answers).fetchImpl });
    assert.equal(result.kept, true);
    assert.equal(result.lines[1], `::warning::The encrypted artifact wasn't deleted, so it stays public until it expires: ${why}.`);
  }
});

test('no sealed file is a notice, as when the agent never started', async t => {
  const result = await keepSealed({ env: keepJob, sealedFile: files(t).sealedFile, fetchImpl: services().fetchImpl });
  assert.match(result.lines[0], /^::notice::/);
});

test('a failed review says where the transcript should be, without claiming it is there', () => {
  assert.equal(transcriptNote({ TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: KEY }), `The run's transcript should be kept as \`${KEY}\`; the job that keeps it says if it wasn't.`);
  assert.equal(transcriptNote({ TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: 'x' }), '');
});

test('review: the job that runs the agent never sees R2 or the private key, and uploads only the sealed file', () => {
  const text = fs.readFileSync(path.join(ROOT, 'actions/review/action.yml'), 'utf8');
  assert.doesNotMatch(text, /inputs\.r2-|private-key|PRIVATE_KEY/);
  const steps = text.split(/\n    - /).slice(1);
  const names = steps.map(step => step.match(/^(?:name|uses): (.+)$/m)[1]);
  assert.ok(names.indexOf('Encrypt the transcript') > names.indexOf('Run the reviewer'));
  const sealing = steps[names.indexOf('Encrypt the transcript')];
  assert.match(sealing, /if: always\(\) && steps\.agent\.outcome != 'skipped'/);
  assert.match(sealing, /continue-on-error: true/);
  const handover = steps[names.indexOf('Hand the encrypted transcript over')];
  assert.match(handover, /if: always\(\) && steps\.transcript\.outputs\.kept == 'sealed'/);
  assert.match(handover, /path: \$\{\{ runner\.temp \}\}\/sealed\/transcript\.sealed\n/);
  assert.match(handover, /retention-days: 1\n/);
  const uploads = steps.filter(step => /upload-artifact@/.test(step));
  assert.ok(uploads.every(step => !/runner\.temp \}\}\/agent/.test(step)), 'no upload of the plain transcript');
});
