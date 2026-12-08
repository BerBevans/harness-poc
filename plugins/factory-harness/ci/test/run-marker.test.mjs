import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holdsMarker, noticeMarker, readNoticeHead, readRunMarker, runMarker, withMarker } from '../lib/run-marker.mjs';

const SHA = 'b'.repeat(40);

test('a marker round-trips through a comment', () => {
  const body = withMarker('Done: lists added.', { kind: 'fix', outcome: 'done', head: SHA });
  assert.equal(body, `Done: lists added.\n\n<!-- factory-run kind=fix outcome=done head=${SHA} -->`);
  assert.deepEqual(readRunMarker(body), { kind: 'fix', outcome: 'done', head: SHA });
  assert.deepEqual(readRunMarker(`${body}\n\n`), { kind: 'fix', outcome: 'done', head: SHA }, 'trailing blank lines are fine');
});

test('a run that didn\'t end validly or pushed nothing is marked failed and none', () => {
  assert.equal(runMarker({ kind: 'implement', outcome: null, head: null }), '<!-- factory-run kind=implement outcome=failed head=none -->');
  assert.deepEqual(readRunMarker(withMarker('x', { kind: 'implement', outcome: null, head: null })), { kind: 'implement', outcome: 'failed', head: null });
});

test('only an exact marker on the last line counts', () => {
  const marker = `<!-- factory-run kind=implement outcome=done head=${SHA} -->`;
  for (const body of [
    `${marker}\nMore text after it.`,
    `Text <!-- factory-run kind=implement outcome=done head=${SHA} -->`,
    `<!--  factory-run kind=implement outcome=done head=${SHA} -->`,
    `<!-- factory-run kind=implement outcome=done head=${SHA.slice(1)} -->`,
    `<!-- factory-run kind=implement outcome=done head=${SHA.toUpperCase()} -->`,
    `<!-- factory-run kind=review outcome=done head=${SHA} -->`,
    `<!-- factory-run kind=implement outcome=finished head=${SHA} -->`,
    '', null, undefined,
  ]) assert.equal(readRunMarker(body), null, String(body));
});

test('a bad kind, outcome or head is refused when writing', () => {
  assert.throws(() => runMarker({ kind: 'repair', outcome: 'done', head: SHA }), /run kind must be one of implement, fix/);
  assert.throws(() => runMarker({ kind: 'fix', outcome: 'finished', head: SHA }), /isn't a valid run marker/);
  assert.throws(() => runMarker({ kind: 'fix', outcome: 'done', head: 'main' }), /isn't a valid run marker/);
});

test('anything that looks like a marker is spotted, however it is spaced or cased', () => {
  for (const text of ['<!-- factory-run', '<!--factory-run', '<!--\n  FACTORY-RUN kind=fix -->']) assert.equal(holdsMarker(text), true, text);
  assert.equal(holdsMarker('A factory run finished.'), false);
});

test('a notice marker names its head, is no run marker, and counts as a marker the agent can\'t write', () => {
  const body = `Over to you.\n\n${noticeMarker(SHA)}`;
  assert.equal(readNoticeHead(body), SHA);
  assert.equal(readRunMarker(body), null);
  assert.equal(readNoticeHead(withMarker('x', { kind: 'fix', outcome: 'done', head: SHA })), null);
  assert.equal(readNoticeHead(`${noticeMarker(SHA)}\nmore`), null);
  assert.ok(holdsMarker('<!-- factory-fix-notice head=x -->'));
  assert.ok(holdsMarker('<!--FACTORY-anything'));
  assert.throws(() => noticeMarker('main'), /isn't a commit SHA/);
});
