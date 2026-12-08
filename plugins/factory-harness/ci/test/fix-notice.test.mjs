import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noticeBody, run } from '../fix-notice.mjs';
import { readNoticeHead, readRunMarker } from '../lib/run-marker.mjs';

const HEAD = 'c'.repeat(40);
const env = {
  FIX_ISSUE: '4', FIX_HEAD: HEAD, FIX_NOTICE: 'cap', BUILD_RUN_ID: '5', BUILD_RUN_ATTEMPT: '2',
  GITHUB_SERVER_URL: 'https://github.example', GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'acme/product', GITHUB_TOKEN: 't',
};

test('the notice is fixed text that links the failed Build and ends with its marker', () => {
  const cap = noticeBody({ notice: 'cap', head: HEAD, buildUrl: 'https://x/runs/5/attempts/2' });
  assert.match(cap, /^\*\*Over to you\.\*\* Build still fails at c{40}, and the fix loop has used its 2 attempts/);
  assert.match(cap, /\[The failed Build\]\(https:\/\/x\/runs\/5\/attempts\/2\)/);
  assert.equal(readNoticeHead(cap), HEAD);
  assert.equal(readRunMarker(cap), null);
  assert.match(noticeBody({ notice: 'other-job', head: HEAD, buildUrl: 'u' }), /in a job the fix loop doesn't take/);
  assert.throws(() => noticeBody({ notice: 'blocked', head: HEAD, buildUrl: 'u' }), /FIX_NOTICE must be one of cap, other-job/);
  assert.throws(() => noticeBody({ notice: 'cap', head: 'main', buildUrl: 'u' }), /FIX_HEAD must be a commit SHA/);
});

test('it posts one comment on the issue and makes no other request', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, method: options.method, body: JSON.parse(options.body) });
    return { ok: true, status: 201, json: async () => ({}) };
  };
  await run({ env, fetchImpl });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.equal(requests[0].url, 'https://api.example/repos/acme/product/issues/4/comments');
  assert.match(requests[0].body.body, /\(https:\/\/github\.example\/acme\/product\/actions\/runs\/5\/attempts\/2\)/);

  for (const [overrides, error] of [
    [{ FIX_ISSUE: '4; x' }, /FIX_ISSUE must be an issue number/],
    [{ BUILD_RUN_ATTEMPT: '0' }, /must name the failed Build attempt/],
    [{ BUILD_RUN_ID: '' }, /must name the failed Build attempt/],
    [{ FIX_NOTICE: '' }, /FIX_NOTICE must be one of/],
  ]) await assert.rejects(run({ env: { ...env, ...overrides }, fetchImpl }), error);
  assert.equal(requests.length, 1, 'a bad value posts nothing');
});
