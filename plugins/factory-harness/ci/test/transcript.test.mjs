import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TRANSCRIPT_KEY, transcriptNote, withTranscriptNote } from '../lib/transcript.mjs';
import { transcriptKey } from '../lib/r2.mjs';

const KEY = 'house-todo-list/issue-133/49627243051-1-implement.jsonl.gz';

test('a kept transcript is named by its key, and one not kept says so', () => {
  assert.equal(transcriptNote({ TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: KEY }), `The run's transcript should be kept as \`${KEY}\`; the job that keeps it says if it wasn't.`);
  assert.equal(transcriptNote({ TRANSCRIPT_KEPT: 'false', TRANSCRIPT_KEY: '' }), 'The run\'s transcript wasn\'t kept.');
});

test('there is no note when the step didn\'t run, or its key isn\'t one the upload makes', () => {
  assert.equal(transcriptNote({}), '');
  for (const key of ['https://account.r2.cloudflarestorage.com/bucket/x.jsonl.gz', `${KEY}\n@owner`, 'house-todo-list/issue-1/1-1-Spec.jsonl.gz', `${KEY}\``]) {
    assert.equal(transcriptNote({ TRANSCRIPT_KEPT: 'sealed', TRANSCRIPT_KEY: key }), '', key);
  }
});

test('the note follows the text as a sentence of its own, and nothing is added without one', () => {
  assert.equal(withTranscriptNote('It failed.', { TRANSCRIPT_KEPT: 'false' }), 'It failed. The run\'s transcript wasn\'t kept.');
  assert.equal(withTranscriptNote('It failed.', {}), 'It failed.');
});

test('every key the upload makes is one the note shows', () => {
  const base = { GITHUB_REPOSITORY: 'owner/house-todo-list', GITHUB_RUN_ID: '49627243051', GITHUB_RUN_ATTEMPT: '2' };
  for (const [role, issue] of [['implement', '133'], ['fix', '133'], ['spec', '7'], ['reviewer', '']]) {
    const key = transcriptKey({ ...base, AGENT_ROLE: role, FACTORY_ISSUE: issue });
    assert.match(key, TRANSCRIPT_KEY);
  }
});
