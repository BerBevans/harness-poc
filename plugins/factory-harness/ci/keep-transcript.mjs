// Opens the transcript an agent's job encrypted, puts it in the private R2 bucket, then deletes the
// artifact it came in. It runs in a job where no agent ever ran, the only one with the private key and
// the R2 token. The sealed file is untrusted: it's never run or unpacked, and the object key it names
// must belong to this workflow run and role, so it can't overwrite another run's transcript.
// It never fails the job, and leaves the artifact, which expires, when the transcript wasn't stored,
// so the job can be run again.
//
// Usage: node keep-transcript.mjs <sealed file>
// Environment: TRANSCRIPT_PRIVATE_KEY (PEM), the four R2_ settings, AGENT_ROLE, ARTIFACT_NAME,
// DOWNLOAD_OUTCOME (the download step's), GITHUB_TOKEN (needs actions write), GITHUB_API_URL,
// GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT.

import fs from 'node:fs';
import { runIfMain } from './lib/pull-request.mjs';
import { unseal } from './lib/seal.mjs';
import { TRANSCRIPT_KEY } from './lib/transcript.mjs';
import { putTranscript, R2_SETTINGS } from './upload-transcript.mjs';

const API_TIMEOUT_MS = 30_000;

/** Whether the object key names this run and role. An earlier attempt will do: this job can be run again alone. */
export function belongsToRun(objectKey, env) {
  if (!TRANSCRIPT_KEY.test(objectKey)) return false;
  const [repo, , file] = objectKey.split('/');
  const [, run, attempt, role] = /^(\d+)-(\d+)-([a-z-]+)\.jsonl\.gz$/.exec(file);
  return repo === env.GITHUB_REPOSITORY.split('/')[1] && run === env.GITHUB_RUN_ID && Number(attempt) <= Number(env.GITHUB_RUN_ATTEMPT) && role === env.AGENT_ROLE;
}

/** Deletes this run's artifacts with the given name. */
async function deleteArtifact({ env, fetchImpl }) {
  const base = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions`;
  const call = async (url, method) => {
    const response = await fetchImpl(url, {
      method, signal: AbortSignal.timeout(API_TIMEOUT_MS),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN}`, 'x-github-api-version': '2022-11-28' },
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    return response;
  };
  const listed = await (await call(`${base}/runs/${env.GITHUB_RUN_ID}/artifacts?name=${encodeURIComponent(env.ARTIFACT_NAME)}`, 'GET')).json();
  const ours = listed.artifacts.filter(({ name }) => name === env.ARTIFACT_NAME);
  if (ours.length === 0) throw new Error('GitHub lists no such artifact');
  for (const { id } of ours) await call(`${base}/artifacts/${id}`, 'DELETE');
}

/** Never throws: resolves to { kept, lines }. */
export async function keepSealed({ env, sealedFile, fetchImpl = fetch, now }) {
  if (env.DOWNLOAD_OUTCOME !== 'success') return { kept: false, lines: ['::warning::The transcript wasn\'t kept: the download of its artifact failed. Run this job again to retry.'] };
  if (!fs.existsSync(sealedFile)) return { kept: false, lines: ['::notice::There is no encrypted transcript, so there is nothing to keep. If an agent ran, its job says why.'] };
  let objectKey;
  try {
    const missing = ['TRANSCRIPT_PRIVATE_KEY', ...R2_SETTINGS].filter(name => !env[name]);
    if (missing.length > 0) throw new Error(`${missing.join(', ')} not set`);
    const opened = unseal({ sealed: fs.readFileSync(sealedFile), privateKey: env.TRANSCRIPT_PRIVATE_KEY });
    if (!belongsToRun(opened.objectKey, env)) throw new Error('its object key isn\'t one for this run and role');
    objectKey = opened.objectKey;
    await putTranscript({ env, key: objectKey, body: opened.data, fetchImpl, now });
  } catch (error) {
    return { kept: false, lines: [`::warning::The transcript wasn't kept: ${error.message}. The encrypted artifact is still there until it expires: run this job again to retry.`] };
  }
  const lines = [`Kept the transcript as ${objectKey}.`];
  try {
    await deleteArtifact({ env, fetchImpl });
    lines.push('Deleted the encrypted artifact.');
  } catch (error) {
    lines.push(`::warning::The encrypted artifact wasn't deleted, so it stays public until it expires: ${error.message}.`);
  }
  return { kept: true, lines };
}

await runIfMain(import.meta.url, async env => {
  const [sealedFile] = process.argv.slice(2);
  if (!sealedFile) throw new Error('Usage: keep-transcript.mjs <sealed file>');
  return { passed: true, lines: (await keepSealed({ env, sealedFile })).lines };
});
