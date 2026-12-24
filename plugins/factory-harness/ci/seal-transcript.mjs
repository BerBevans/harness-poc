// Encrypts an agent run's transcript for the keep-transcript action, which stores it from a job where
// no agent ran. It runs in the agent's job after the agent has exited, and holds no secret: only a
// public key. It fails closed: without a usable key it writes no file, so plain text is never uploaded.
// It never fails the job, as the transcript is for troubleshooting and losing it mustn't cost a run.
//
// Usage: node seal-transcript.mjs <transcript file> <sealed file>
// Environment: TRANSCRIPT_PUBLIC_KEY (PEM, empty to keep nothing), the variables transcriptKey reads,
// and GITHUB_OUTPUT, which gets key=<object key> and kept=sealed or false.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { runIfMain } from './lib/pull-request.mjs';
import { seal } from './lib/seal.mjs';
import { transcriptKey } from './upload-transcript.mjs';

/** Never throws: resolves to { kept, key, lines }. */
export function sealTranscript({ env, transcriptFile, sealedFile }) {
  const lost = line => ({ kept: 'false', key: '', lines: [line] });
  try {
    // A file already there didn't come from this step, and the upload would make it public.
    fs.rmSync(sealedFile, { recursive: true, force: true });
    if (!env.TRANSCRIPT_PUBLIC_KEY) return lost('::warning::No transcript public key, so the transcript isn\'t kept.');
    const key = transcriptKey(env);
    if (!fs.existsSync(transcriptFile)) return lost('::notice::The agent left no transcript, so there is nothing to keep.');
    const sealed = seal({ data: zlib.gzipSync(fs.readFileSync(transcriptFile)), objectKey: key, publicKey: env.TRANSCRIPT_PUBLIC_KEY });
    fs.mkdirSync(path.dirname(sealedFile), { recursive: true });
    fs.writeFileSync(sealedFile, sealed, { flag: 'wx' });
    return { kept: 'sealed', key, lines: [`Encrypted the transcript, to be kept as ${key} (${sealed.length} bytes).`] };
  } catch (error) {
    return lost(`::warning::The transcript wasn't kept: ${error.message}.`);
  }
}

await runIfMain(import.meta.url, async env => {
  const [transcriptFile, sealedFile] = process.argv.slice(2);
  if (!transcriptFile || !sealedFile) throw new Error('Usage: seal-transcript.mjs <transcript file> <sealed file>');
  const result = sealTranscript({ env, transcriptFile, sealedFile });
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `key=${result.key}\nkept=${result.kept}\n`);
  return { passed: true, lines: result.lines };
});
