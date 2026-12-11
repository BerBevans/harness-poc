import { test } from 'node:test';
import assert from 'node:assert/strict';
import { annotation, fetchChangedFiles, getJson, parseUserIds, RETRY_DELAYS_MS } from '../lib/pull-request.mjs';
import { fakeApi } from './helpers.mjs';

test('user IDs parse from commas or spaces', () => {
  assert.deepEqual(parseUserIds('1001, 1002 1003'), [1001, 1002, 1003]);
});

test('an empty exempt list is an error, not an empty list', () => {
  assert.throws(() => parseUserIds(' '), /EXEMPT_USER_IDS is empty/);
  assert.throws(() => parseUserIds(undefined), /EXEMPT_USER_IDS is empty/);
});

test('logins are rejected, because a login can be renamed and reused', () => {
  assert.throws(() => parseUserIds('1001,owner'), /numeric user IDs, not logins: "owner"/);
});

const manyFiles = count => Array.from({ length: count }, (_, i) => ({ filename: `src/f${i}.cs`, status: 'added' }));

test('fetches every page until a short one', async () => {
  const api = fakeApi(manyFiles(250));
  const files = await fetchChangedFiles({ apiUrl: 'https://api', repository: 'o/r', number: 7, token: 't', fetchImpl: api.fetchImpl });
  assert.equal(files.length, 250);
  assert.equal(api.urls.length, 3);
  assert.equal(api.urls[0], 'https://api/repos/o/r/pulls/7/files?per_page=100&page=1');
});

test('stops at the API limit of 3,000 files', async () => {
  const api = fakeApi(manyFiles(3500));
  const files = await fetchChangedFiles({ apiUrl: 'https://api', repository: 'o/r', number: 7, token: 't', fetchImpl: api.fetchImpl });
  assert.equal(files.length, 3000);
});

test('an API error throws rather than passing', async () => {
  const api = fakeApi([], { status: 403 });
  await assert.rejects(
    fetchChangedFiles({ apiUrl: 'https://api', repository: 'o/r', number: 7, token: 't', fetchImpl: api.fetchImpl }),
    /GitHub API returned 403/);
});

// Answers each call with the next of `answers`: a status, or an Error to throw. Records the waits.
function flakyApi(...answers) {
  const calls = [];
  const slept = [];
  const fetchImpl = async () => {
    const answer = answers[calls.length] ?? 200;
    calls.push(answer);
    if (answer instanceof Error) throw answer;
    return { ok: answer === 200, status: answer, json: async () => ({ answer: 'body' }) };
  };
  const read = () => getJson('https://api/x', 't', fetchImpl, { sleep: async ms => { slept.push(ms); } });
  return { calls, slept, read };
}

test('a read retries a 5xx or 429 after each delay and returns the answer that follows', async () => {
  const api = flakyApi(503, 429, 502, 200);
  assert.deepEqual(await api.read(), { answer: 'body' });
  assert.equal(api.calls.length, 4);
  assert.deepEqual(api.slept, RETRY_DELAYS_MS);
});

test('a read that keeps failing gives up after the last delay and says how often it tried', async () => {
  const api = flakyApi(500, 500, 500, 500, 200);
  await assert.rejects(api.read(), /GitHub API returned 500 for https:\/\/api\/x \(tried 4 times\)\./);
  assert.equal(api.calls.length, 4);
});

test('a read fails at once on a status a retry cannot fix', async () => {
  for (const status of [401, 403, 404, 422]) {
    const api = flakyApi(status, 200);
    await assert.rejects(api.read(), new RegExp(`returned ${status} for https://api/x\\.$`));
    assert.equal(api.calls.length, 1, `${status} must not be retried`);
  }
});

test('a read retries a network failure, but not an error of any other kind', async () => {
  const network = flakyApi(new TypeError('fetch failed'), 200);
  assert.deepEqual(await network.read(), { answer: 'body' });
  assert.equal(network.calls.length, 2);

  const bug = flakyApi(new RangeError('a bug'), 200);
  await assert.rejects(bug.read(), /a bug/);
  assert.equal(bug.calls.length, 1);

  const down = flakyApi(...Array(4).fill(new TypeError('fetch failed')));
  await assert.rejects(down.read(), /fetch failed/);
  assert.equal(down.calls.length, 4);
});

test('an annotation can point at a line', () => {
  assert.equal(annotation('src/A.cs', 'Adds a suppression.', 12), '::error file=src/A.cs,line=12::Adds a suppression.');
});
