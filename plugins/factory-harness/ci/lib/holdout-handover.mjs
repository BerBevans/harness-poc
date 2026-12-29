// How the scripts that write to the private holdout repo pass what `prepare` read to `post`. When post is a
// job of its own, the state file travels as an artifact, which the agent's job could replace. So prepare
// gives its hash as an output, and post refuses any other file.
//
// Environment, for post: AGENT_OUTCOME and, in a job of its own, STATE_HASH and WITHHELD (from
// pack-files.mjs, or lost).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WITHHELD } from '../spec-post.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');

/** Saves what prepare read, and returns its hash. */
export function saveState(stateFile, state) {
  const saved = JSON.stringify(state);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, saved);
  return hash(saved);
}

/** What prepare read, as { state }, or the { problem } that stops the post. */
export function readState(stateFile, env) {
  if (env.AGENT_OUTCOME !== 'success') return { problem: 'the agent didn\'t run, failed, was cancelled, timed out or reached its turn cap' };
  const withheld = env.WITHHELD ?? 'none';
  if (withheld !== 'none') return { problem: `its files weren't handed over (${Object.hasOwn(WITHHELD, withheld) ? withheld : 'lost'}), as the log of its job or this one says` };
  const saved = fs.readFileSync(stateFile, 'utf8');
  if (env.STATE_HASH !== undefined && hash(saved) !== env.STATE_HASH) return { problem: 'what the first job read was changed on its way here' };
  return { state: JSON.parse(saved) };
}

/** Starts the branch for a new PR and returns null, or the problem if one was opened since prepare ran. */
export async function startNewBranch(repo, branch) {
  // Starting the branch again would throw away the owner's edits, if only this job was run again.
  const opened = await repo.openPr(branch);
  if (opened) return `PR #${opened.number} is already open and may hold your edits. Run the whole workflow again to continue from it`;
  await repo.startBranch(branch);
  return null;
}
