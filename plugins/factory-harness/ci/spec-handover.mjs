// Packs a spec agent round for the job that posts it, so the job that runs the agent never holds the
// App's key. Copies the agent's three files into a folder that the workflow uploads as an artifact.
//
// Anyone can download an artifact, so this looks for secrets first and copies nothing if it finds one.
// The posting job can't know the secret values, so spec-post.mjs repeats that scan by shape only, with
// every other check. One missing or invalid file isn't decided here: spec-post.mjs says what was wrong.
//
// Usage: node spec-handover.mjs <checkout> <folder>
// Environment: SECRET_VALUES (as for spec-post.mjs) and GITHUB_OUTPUT, which gets withheld=<a reason in
// WITHHELD in spec-post.mjs, or none>.

import fs from 'node:fs';
import path from 'node:path';
import { runIfMain } from './lib/pull-request.mjs';
import { readUntrusted } from './lib/untrusted-file.mjs';
import { AGENT_FILES, findSecrets, knownSecrets } from './spec-post.mjs';

const RUN_FOLDER = '.factory/run';

/** Fills the folder, unless something is wrong with the files, and returns { withheld, lines }. */
export function giveRound({ repo, folder, secretValues }) {
  const withhold = (withheld, why) => ({ withheld, lines: [`::error::Not handed over: ${why}.`] });
  const present = fs.readdirSync(path.join(repo, RUN_FOLDER));
  const extra = present.filter(name => !AGENT_FILES.includes(name));
  if (extra.length > 0) return withhold('unusable', `${extra.length} unexpected file${extra.length === 1 ? '' : 's'} in ${RUN_FOLDER}`);

  // An empty folder can't be uploaded, so the posting job would only see lost files.
  if (!present.some(name => AGENT_FILES.slice(1).includes(name))) return withhold('empty', 'the agent wrote none of its files');

  const files = [];
  for (const name of AGENT_FILES.slice(1).filter(file => present.includes(file))) {
    try {
      files.push([name, readUntrusted(repo, `${RUN_FOLDER}/${name}`)]);
    } catch {
      return withhold('unusable', `${name} isn't a plain file of a sensible size`);
    }
  }
  const secrets = findSecrets(files.map(([, text]) => text).join('\n'), secretValues);
  if (secrets.length > 0) return withhold('secret', `the files looked like they held ${[...new Set(secrets)].join(' and ')}`);

  fs.mkdirSync(folder, { recursive: true });
  for (const [name, text] of files) fs.writeFileSync(path.join(folder, name), text, { flag: 'wx' });
  return { withheld: 'none', lines: [`Handed over ${files.length} files.`] };
}

await runIfMain(import.meta.url, env => {
  const [repo, folder] = process.argv.slice(2);
  if (!repo || !folder) throw new Error('Usage: spec-handover.mjs <checkout> <folder>');
  const { withheld, lines } = giveRound({ repo, folder, secretValues: knownSecrets(env.SECRET_VALUES) });
  fs.appendFileSync(env.GITHUB_OUTPUT, `withheld=${withheld}\n`);
  // Withholding is a decision, not a failure: the posting job says so on the issue.
  return { passed: true, lines };
});
