// Lists and downloads the factory's agent transcripts from the R2 bucket, for diagnosing a run on the
// owner's machine. It uses a read-only token kept outside every repo (R2_ENDPOINT, R2_BUCKET_NAME,
// R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY, one NAME=value per line) and the harness's own signer.
// Transcripts can hold spec drafts and holdout material: never paste what they say into an issue,
// a PR or a comment.
//
// Usage: node fetch-transcript.mjs <settings file> list [<key prefix>]
//        node fetch-transcript.mjs <settings file> get <object key> <output .jsonl>
// In the Claude Code sandbox, set NODE_USE_ENV_PROXY=1 and allow *.r2.cloudflarestorage.com.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { R2_SETTINGS, r2Request } from '../../plugins/factory-harness/ci/upload-transcript.mjs';
import { TRANSCRIPT_KEY } from '../../plugins/factory-harness/ci/lib/transcript.mjs';

/** Reads NAME=value lines; blank lines and # comments are skipped. Throws if a setting is missing. */
export function readSettings(text) {
  const settings = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const at = trimmed.indexOf('=');
    if (at > 0) settings[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim();
  }
  const missing = R2_SETTINGS.filter(name => !settings[name]);
  if (missing.length > 0) throw new Error(`The settings file doesn't set ${missing.join(', ')}.`);
  return settings;
}

/** The keys, sizes and times in a ListObjectsV2 answer. */
export const listedObjects = xml => [...xml.matchAll(/<Contents>(.*?)<\/Contents>/gs)].map(([, entry]) => ({
  key: /<Key>([^<]+)<\/Key>/.exec(entry)?.[1] ?? '',
  size: Number(/<Size>(\d+)<\/Size>/.exec(entry)?.[1] ?? 0),
  modified: /<LastModified>([^<]+)<\/LastModified>/.exec(entry)?.[1] ?? '',
}));

async function send(request, fetchImpl) {
  const response = await fetchImpl(request.url, request.init);
  if (response.ok) return response;
  const code = /<Code>([A-Za-z]+)<\/Code>/.exec(await response.text())?.[1];
  throw new Error(`R2 answered ${response.status}${code ? ` ${code}` : ''}.`);
}

export async function main(args, fetchImpl = fetch) {
  const [settingsFile, command, keyOrPrefix = '', output] = args;
  if (!settingsFile || !['list', 'get'].includes(command) || (command === 'get' && (!keyOrPrefix || !output))) {
    throw new Error('Usage: fetch-transcript.mjs <settings file> list [<key prefix>] | get <object key> <output .jsonl>');
  }
  const settings = readSettings(fs.readFileSync(settingsFile, 'utf8'));
  if (command === 'list') {
    // One page of up to 1,000 keys; a longer list says so, to be narrowed with a prefix.
    const response = await send(r2Request({ settings, method: 'GET', query: { 'list-type': '2', prefix: keyOrPrefix } }), fetchImpl);
    const xml = await response.text();
    const lines = listedObjects(xml).map(({ key, size, modified }) => `${key}  ${size}  ${modified}`);
    return /<IsTruncated>true<\/IsTruncated>/.test(xml) ? [...lines, 'More keys than one page holds: give a longer prefix.'] : lines;
  }
  if (!TRANSCRIPT_KEY.test(keyOrPrefix)) throw new Error('That isn\'t a transcript key, such as house-todo-list/issue-133/49627243051-1-implement.jsonl.gz.');
  const response = await send(r2Request({ settings, method: 'GET', key: keyOrPrefix }), fetchImpl);
  const text = zlib.gunzipSync(Buffer.from(await response.arrayBuffer()));
  // wx: never overwrite a file already there; 0600, since the transcript is private.
  fs.writeFileSync(output, text, { mode: 0o600, flag: 'wx' });
  return [`Wrote ${output} (${text.length} bytes).`];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    for (const line of await main(process.argv.slice(2))) console.log(line);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
