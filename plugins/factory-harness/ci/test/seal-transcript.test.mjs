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
import { sealTranscript } from '../seal-transcript.mjs';
import { env, readWorkflow } from './workflow-jobs.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const pair = bits => crypto.generateKeyPairSync('rsa', { modulusLength: bits, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const { publicKey, privateKey } = pair(3072);
const TEXT = '{"type":"system","subtype":"init"}\n{"type":"result","result":"the hidden words"}\n';
const KEY = 'house-todo-list/issue-133/48854295686-1-reviewer.jsonl.gz';
const agentJob = { TRANSCRIPT_PUBLIC_KEY: publicKey, GITHUB_REPOSITORY: 'owner/house-todo-list', GITHUB_RUN_ID: '48854295686', GITHUB_RUN_ATTEMPT: '1', AGENT_ROLE: 'reviewer', FACTORY_ISSUE: '133' };
const keepJob = {
  TRANSCRIPT_PRIVATE_KEY: privateKey, AGENT_ROLE: 'reviewer', ARTIFACT_NAME: 'sealed-transcript-reviewer', GITHUB_TOKEN: 'token',
  GITHUB_API_URL: 'https://api.github.com', GITHUB_REPOSITORY: 'owner/house-todo-list', GITHUB_RUN_ID: '48854295686', GITHUB_RUN_ATTEMPT: '2', DOWNLOAD_OUTCOME: 'success',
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
    assert.match(result.lines[0], /^::warning::/);
    assert.ok(!fs.existsSync(sealedFile));
    assert.ok(!key || !result.lines.join('').includes(key));
  });
}

test('a run that left no transcript gets a notice, not a warning', t => {
  const { transcriptFile, sealedFile } = files(t);
  fs.rmSync(transcriptFile);
  const result = sealTranscript({ env: agentJob, transcriptFile, sealedFile });
  assert.equal(result.kept, 'false');
  assert.match(result.lines[0], /^::notice::The agent left no transcript/);
});

test('a changed byte, a changed object key or another private key all fail to open', () => {
  const sealed = seal({ data: Buffer.from(TEXT), objectKey: KEY, publicKey });
  assert.equal(unseal({ sealed, privateKey }).data.toString(), TEXT);
  const flipped = Buffer.from(sealed);
  flipped[flipped.length - 1] ^= 1;
  const renamed = Buffer.from(sealed.toString('latin1').replace('issue-133', 'issue-134'), 'latin1');
  for (const [file, key] of [[flipped, privateKey], [renamed, privateKey], [sealed, pair(3072).privateKey], [Buffer.from('plain'), privateKey]]) {
    assert.throws(() => unseal({ sealed: file, privateKey: key }), /doesn't open with this private key, or it was changed/);
  }
  // Node takes a GCM tag as short as 4 bytes unless told its length, and a short one can be guessed.
  const [header, body] = [sealed.subarray(0, sealed.indexOf(10)), sealed.subarray(sealed.indexOf(10))];
  const { tag, ...rest } = JSON.parse(header);
  const short = Buffer.concat([Buffer.from(JSON.stringify({ ...rest, tag: Buffer.from(tag, 'base64').subarray(0, 4).toString('base64') })), body]);
  assert.throws(() => unseal({ sealed: short, privateKey }), /doesn't open/);
});

test('a sealed file that names another run, repo or role, or a later attempt, is refused', async t => {
  assert.ok(belongsToRun(KEY, keepJob));
  assert.ok(belongsToRun(KEY.replace('-1-', '-2-'), keepJob));
  for (const objectKey of [KEY.replace('48854295686', '48854295687'), KEY.replace('house-todo-list', 'other'), KEY.replace('reviewer', 'spec'), KEY.replace('-1-', '-3-'), `${KEY}/../../issue-9/x`]) {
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
  const down = await keepSealed({ env: keepJob, sealedFile, fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  assert.match(down.lines[0], /^::warning::The transcript wasn't kept: fetch failed\./);
  const unset = await keepSealed({ env: { ...keepJob, TRANSCRIPT_PRIVATE_KEY: '', R2_BUCKET_NAME: '' }, sealedFile, fetchImpl });
  assert.match(unset.lines[0], /TRANSCRIPT_PRIVATE_KEY, R2_BUCKET_NAME not set/);
  for (const name of ['TRANSCRIPT_PRIVATE_KEY', 'GITHUB_TOKEN', 'R2_ENDPOINT', 'R2_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
    assert.ok(!result.lines.join('').includes(`${keepJob[name]}`), name);
  }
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

test('no sealed file is a notice, as when the agent never started, but a failed download is a warning', async t => {
  const result = await keepSealed({ env: keepJob, sealedFile: files(t).sealedFile, fetchImpl: services().fetchImpl });
  assert.match(result.lines[0], /^::notice::/);
  const failed = await keepSealed({ env: { ...keepJob, DOWNLOAD_OUTCOME: 'failure' }, sealedFile: files(t).sealedFile, fetchImpl: services().fetchImpl });
  assert.match(failed.lines[0], /^::warning::.*the download of its artifact failed/);
});

const action = name => fs.readFileSync(path.join(ROOT, 'actions', name, 'action.yml'), 'utf8');
const stepsOf = text => Object.fromEntries(text.split(/\n    (?:#.*\n    )*- /).slice(1).map(step => [step.match(/^(?:name|uses): (.+)$/m)[1], step]));

const ACTIONS = [
  { name: 'review', role: 'reviewer', agent: 'Run the reviewer', posters: ['Check and keep the findings'], uploads: ['${{ runner.temp }}/review/'] },
  { name: 'spec-agent', role: 'spec', agent: 'Run the spec agent', posters: ['Check and post the round'] },
  { name: 'implement', role: '${{ inputs.mode }}', agent: 'Run the implementer', posters: ['Check the run and plan what to post', 'Post the run'] },
  { name: 'holdout-draft', role: 'holdout-draft', agent: 'Run the holdout drafter', posters: [] },
  { name: 'holdout-tests', role: 'holdout-tests', agent: 'Run the holdout tester', posters: [] },
];

test('every action that runs an agent hands its transcript over', () => {
  const running = fs.readdirSync(path.join(ROOT, 'actions')).filter(name => name !== 'run-agent' && /run-agent\.mjs/.test(action(name)));
  assert.deepEqual(running.sort(), ACTIONS.map(({ name }) => name).sort());
});

for (const { name, role, agent, posters, uploads = [] } of ACTIONS) {
  test(`${name}: the job that runs the agent never sees R2 or the transcript's private key, and uploads only the sealed file`, () => {
    const text = action(name);
    assert.doesNotMatch(text, /r2-|R2_|transcript-private-key|TRANSCRIPT_PRIVATE_KEY/);
    const steps = stepsOf(text);
    const names = Object.keys(steps);
    assert.ok(names.indexOf('Encrypt the transcript') > names.indexOf(agent));
    const sealing = steps['Encrypt the transcript'];
    assert.match(sealing, /if: always\(\) && steps\.agent\.outcome != 'skipped'/);
    assert.match(sealing, /continue-on-error: true/);
    assert.ok(sealing.includes(`AGENT_ROLE: ${role}\n`));
    assert.match(sealing, /seal-transcript\.mjs" "\$RUNNER_TEMP\/agent\/transcript\.jsonl" "\$RUNNER_TEMP\/sealed\/transcript\.sealed"/);
    const handover = steps['Hand the encrypted transcript over'];
    assert.match(handover, /if: always\(\) && steps\.transcript\.outputs\.kept == 'sealed'/);
    assert.match(handover, /continue-on-error: true/);
    assert.ok(handover.includes(`name: sealed-transcript-${role}\n`));
    assert.match(handover, /retention-days: 1\n/);
    const uploaded = text.split('actions/upload-artifact@').slice(1).map(rest => /\n {8}path: (.+)\n/.exec(rest)[1]);
    assert.deepEqual(uploaded, ['${{ runner.temp }}/sealed/transcript.sealed', ...uploads]);
  });

  test(`${name}: a handover that fails or is cancelled is a warning, and whatever posts the run says the transcript wasn't kept`, () => {
    const steps = stepsOf(action(name));
    assert.match(steps['Hand the encrypted transcript over'], /^ {6}id: handover$/m);
    assert.match(steps['Warn that the transcript is lost'], /if: always\(\) && steps\.transcript\.outputs\.kept == 'sealed' && steps\.handover\.outcome != 'success'\n[^]*::warning::/);
    for (const poster of posters) {
      assert.match(steps[poster], /TRANSCRIPT_KEPT: \$\{\{ steps\.transcript\.outputs\.kept == 'sealed' && steps\.handover\.outcome != 'success' && 'false' \|\| steps\.transcript\.outputs\.kept \}\}/);
      assert.match(steps[poster], /TRANSCRIPT_KEY: \$\{\{ steps\.transcript\.outputs\.key \}\}/);
    }
  });
}

const WORKFLOWS = [
  ['holdout-draft', 'holdout-draft', 'Run the holdout drafter', 'Pack the draft'],
  ['holdout-tests', 'holdout-tests', 'Run the holdout tester', 'Pack the tests'],
  ['implementer', '${{ inputs.mode }}', 'Run the implementer', 'Pack the work'],
  ['spec-agent', 'spec', 'Run the spec agent', 'Pack the round'],
];

test('every reusable workflow that runs an agent is checked below', () => {
  const folder = path.join(ROOT, '.github/workflows');
  const running = fs.readdirSync(folder).filter(file => { const text = fs.readFileSync(path.join(folder, file), 'utf8'); return /^  workflow_call:/m.test(text) && /run-agent\.mjs/.test(text); });
  assert.deepEqual(running.sort(), WORKFLOWS.map(([file]) => `${file}.yml`));
});

for (const [file, role, agent, pack] of WORKFLOWS) {
  test(`${file}.yml: the agent's job seals its transcript, hands it over for a day, and says so when it's lost`, () => {
    const { jobs, steps, step } = readWorkflow(`${file}.yml`);
    const names = steps('agent').map(text => text.match(/name: (.+)/)[1]);
    assert.equal(names.indexOf('Encrypt the transcript'), names.indexOf(agent) + 1);
    assert.deepEqual(names.filter((_, i) => steps('agent')[i].includes('secrets.claude-code-oauth-token')), [agent, pack], 'only the agent and the secret check see the Claude token');
    const sealing = step('agent', 'Encrypt the transcript');
    assert.match(sealing, /id: transcript\n +if: always\(\) && steps\.agent\.outcome != 'skipped'\n +continue-on-error: true\n/);
    assert.ok(sealing.includes(`AGENT_ROLE: ${role}\n`));
    assert.match(sealing, /seal-transcript\.mjs" "\$RUNNER_TEMP\/agent\/transcript\.jsonl" "\$RUNNER_TEMP\/sealed\/transcript\.sealed"/);
    const handover = step('agent', 'Hand the encrypted transcript over');
    assert.match(handover, /id: transcript-handover\n +if: always\(\) && steps\.transcript\.outputs\.kept == 'sealed'\n +continue-on-error: true\n/);
    assert.ok(handover.includes(`name: sealed-transcript-${role}\n`));
    assert.match(handover, /path: \$\{\{ runner\.temp \}\}\/sealed\/transcript\.sealed\n[^]*retention-days: 1(?:\n|$)/);
    assert.ok(jobs['keep-transcript'].includes(`          role: ${role}\n`));
    assert.match(step('agent', 'Warn that the transcript is lost'), /if: always\(\) && steps\.transcript\.outputs\.kept == 'sealed' && steps\.transcript-handover\.outcome != 'success'\n[^]*::warning::/);
    // The two that write to a public issue or PR say there whether the transcript was kept.
    const posting = steps('post').filter(text => text.includes('TRANSCRIPT_KEPT'));
    assert.equal(posting.length, { implementer: 2, 'spec-agent': 1 }[file] ?? 0);
    if (posting.length === 0) return;
    assert.match(jobs.agent, /^      transcript-kept: \$\{\{ steps\.transcript\.outputs\.kept == 'sealed' && steps\.transcript-handover\.outcome != 'success' && 'false' \|\| steps\.transcript\.outputs\.kept \}\}$/m);
    assert.match(jobs.agent, /^      transcript-key: \$\{\{ steps\.transcript\.outputs\.key \}\}$/m);
    for (const text of posting) for (const [name, output] of [['KEPT', 'kept'], ['KEY', 'key']]) assert.equal(env(text, `TRANSCRIPT_${name}`), `\${{ needs.agent.outputs.transcript-${output} }}`);
  });
}

test('the keep action looks for the artifact and file the agent\'s job hands over, and runs nothing else', () => {
  const keep = action('keep-transcript');
  for (const field of ['pattern', 'ARTIFACT_NAME']) {
    assert.equal(new RegExp(`${field}: (.+)`).exec(keep)[1], 'sealed-transcript-${{ inputs.role }}', field);
  }
  assert.match(keep, /path: \$\{\{ runner\.temp \}\}\/sealed\n/);
  assert.match(keep, /keep-transcript\.mjs" "\$RUNNER_TEMP\/sealed\/transcript\.sealed"/);
  assert.match(keep, /id: download\n[^]*DOWNLOAD_OUTCOME: \$\{\{ steps\.download\.outcome \}\}/);
  assert.equal(Object.keys(stepsOf(keep)).length, 2);
  assert.doesNotMatch(keep, /actions\/checkout|run-agent/);
});
