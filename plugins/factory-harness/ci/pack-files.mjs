// Packs the files an agent wrote for the job that posts them, so the job that runs the agent never holds
// a key that can write. Copies them into a folder that the workflow uploads as an artifact.
//
// Anyone who can read the repo can download an artifact, so this looks for secrets first and copies
// nothing if it finds one. The posting job can't know the secret values, so its script repeats that scan
// by shape only, with every other check. One missing or invalid file isn't decided here: that script
// says what was wrong.
//
// Usage: node pack-files.mjs <checkout> <folder> <file>...
// A file is a name in the run folder or, with a folder in it, a path from the checkout. It's handed over by
// its own name either way.
// Environment: SECRET_VALUES (as for spec-post.mjs) and GITHUB_OUTPUT, which gets withheld=<a reason in
// WITHHELD in spec-post.mjs, or none>.

import fs from 'node:fs';
import path from 'node:path';
import { runIfMain } from './lib/pull-request.mjs';
import { readUntrusted } from './lib/untrusted-file.mjs';
import { findSecrets, knownSecrets } from './spec-post.mjs';

const RUN_FOLDER = '.factory/run';
// What the agent was given. It may still be there, and is never handed over.
const INPUT = 'input.md';

/** Fills the folder, unless something is wrong with the files, and returns { withheld, lines }. */
export function packFiles({ repo, folder, names, secretValues }) {
  const withhold = (withheld, why) => ({ withheld, lines: [`::error::Not handed over: ${why}.`] });
  const present = fs.readdirSync(path.join(repo, RUN_FOLDER));
  const extra = present.filter(name => name !== INPUT && !names.includes(name));
  if (extra.length > 0) return withhold('unusable', `${extra.length} unexpected file${extra.length === 1 ? '' : 's'} in ${RUN_FOLDER}`);

  const source = name => name.includes('/') ? name : `${RUN_FOLDER}/${name}`;
  const written = names.filter(name => fs.lstatSync(path.join(repo, source(name)), { throwIfNoEntry: false }));
  // An empty folder can't be uploaded, so the posting job would only see lost files.
  if (written.length === 0) return withhold('empty', 'the agent wrote none of its files');

  const files = [];
  for (const name of written) {
    try {
      files.push([path.basename(name), readUntrusted(repo, source(name))]);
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
  const [repo, folder, ...names] = process.argv.slice(2);
  if (!repo || !folder || names.length === 0) throw new Error('Usage: pack-files.mjs <checkout> <folder> <file>...');
  const { withheld, lines } = packFiles({ repo, folder, names, secretValues: knownSecrets(env.SECRET_VALUES) });
  fs.appendFileSync(env.GITHUB_OUTPUT, `withheld=${withheld}\n`);
  // Withholding is a decision, not a failure: the posting job says so.
  return { passed: true, lines };
});
