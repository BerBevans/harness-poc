import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { listedObjects, main, readSettings } from './fetch-transcript.mjs';

const KEY = 'house-todo-list/issue-133/49627243051-1-implement.jsonl.gz';
const SETTINGS = [
  '# read-only token', 'R2_ENDPOINT=https://account.r2.cloudflarestorage.com', 'R2_BUCKET_NAME=harness-transcripts',
  'R2_ACCESS_KEY_ID=read-key-id', 'R2_SECRET_ACCESS_KEY=read-secret=with-equals', '',
].join('\n');

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-transcript-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'read.env'), SETTINGS);
  return dir;
}

const answering = (status, body) => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response(body, { status }); };
  return { calls, fetchImpl };
};

test('settings are NAME=value lines, comments skipped and values kept whole, and a missing one is named', () => {
  assert.equal(readSettings(SETTINGS).R2_SECRET_ACCESS_KEY, 'read-secret=with-equals');
  assert.throws(() => readSettings('R2_ENDPOINT=https://account.r2.cloudflarestorage.com\n'), /doesn't set R2_BUCKET_NAME, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY/);
});

test('list sends a signed ListObjectsV2 request with the prefix and prints each key, size and time', async t => {
  const xml = `<ListBucketResult><Contents><Key>${KEY}</Key><LastModified>2026-12-15T19:29:00.000Z</LastModified><Size>70123</Size></Contents></ListBucketResult>`;
  const api = answering(200, xml);
  const lines = await main([path.join(folder(t), 'read.env'), 'list', 'house-todo-list/issue-133/'], api.fetchImpl);
  assert.deepEqual(lines, [`${KEY}  70123  2026-12-15T19:29:00.000Z`]);
  const url = new URL(api.calls[0].url);
  assert.equal(url.pathname, '/harness-transcripts');
  assert.deepEqual(Object.fromEntries(url.searchParams), { 'list-type': '2', prefix: 'house-todo-list/issue-133/' });
  assert.match(api.calls[0].init.headers.authorization, /^AWS4-HMAC-SHA256 Credential=read-key-id\//);
  assert.deepEqual(listedObjects('<ListBucketResult></ListBucketResult>'), []);
  const more = answering(200, xml.replace('<Contents>', '<IsTruncated>true</IsTruncated><Contents>'));
  assert.equal((await main([path.join(folder(t), 'read.env'), 'list'], more.fetchImpl)).at(-1), 'More keys than one page holds: give a longer prefix.');
});

test('get writes the unzipped transcript, private, and never over a file already there', async t => {
  const dir = folder(t);
  const output = path.join(dir, 'run.jsonl');
  const api = answering(200, zlib.gzipSync('{"type":"system"}\n'));
  assert.deepEqual(await main([path.join(dir, 'read.env'), 'get', KEY, output], api.fetchImpl), [`Wrote ${output} (18 bytes).`]);
  assert.equal(fs.readFileSync(output, 'utf8'), '{"type":"system"}\n');
  assert.equal(fs.statSync(output).mode & 0o777, 0o600);
  assert.equal(new URL(api.calls[0].url).pathname, `/harness-transcripts/${KEY}`);
  await assert.rejects(main([path.join(dir, 'read.env'), 'get', KEY, output], answering(200, zlib.gzipSync('x')).fetchImpl), /EEXIST/);
});

test('get refuses anything but a transcript key, and a refused request names the status and code only', async t => {
  const settingsFile = path.join(folder(t), 'read.env');
  const api = answering(200, '');
  await assert.rejects(main([settingsFile, 'get', '../other-bucket/x', 'out.jsonl'], api.fetchImpl), /isn't a transcript key/);
  assert.equal(api.calls.length, 0);
  await assert.rejects(main([settingsFile, 'list'], answering(403, '<Error><Code>AccessDenied</Code></Error>').fetchImpl), /^Error: R2 answered 403 AccessDenied\.$/);
  await assert.rejects(main([settingsFile, 'get', KEY]), /Usage/);
});
