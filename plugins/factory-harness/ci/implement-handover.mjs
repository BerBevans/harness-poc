// Carries an implementer run between its three jobs, so the job that runs the agent never holds the
// App's key: `prepare` (no agent) makes the branch, `agent` works on it, `post` pushes and comments.
// Each handover is a folder that the workflow uploads as an artifact, with the commits as a git bundle.
//
//   give-branch <folder>             in prepare: the prepared branch and input.md
//   take-branch <folder>             in agent: makes FACTORY_REPO from them, at FACTORY_BASE_SHA
//   give-work <folder>               in agent: the agent's commits and its three output files
//   take-work <folder> <plan file>   in post: imports the commits into FACTORY_REPO, and plans the post
//
// Anyone can download an artifact, so give-work looks for secrets first and hands nothing over if it
// finds one. It runs host git in the agent's checkout, so run it only after implement-integrity.mjs has
// passed. post can't know the secret values, so it repeats that scan by shape only.
//
// Nothing that comes from the agent's job is trusted. No plan is handed over: take-work makes its own,
// checking the commits against the starting commit that prepare reported as a job output. A bundle can't
// lie about a commit, since the SHA fixes the content and the history behind it. take-work never writes
// the commits' files to disk. It believes the agent's job on the agent's and the tests' outcomes and on
// whether changes were left uncommitted: Build runs the tests again on the PR.
//
// Environment: FACTORY_REPO (absolute; take-branch and take-work make it, so it must be empty or
// missing). FACTORY_BASE_SHA (all but give-branch), always branch-prep.mjs's base-sha, from prepare's job
// output. FACTORY_ISSUE (take-branch, take-work). give-work: AGENT_OUTCOME, SECRET_VALUES (as for
// spec-post.mjs) and GITHUB_OUTPUT, where it writes withheld (see WITHHELD) and uncommitted=true|false
// for take-work. take-work: FACTORY_RUN_KIND, AGENT_OUTCOME, TESTS_OUTCOME, WITHHELD, UNCOMMITTED,
// TRANSCRIPT_KEPT and TRANSCRIPT_KEY, from the agent's job's outputs.

import fs from 'node:fs';
import path from 'node:path';
import { INPUT_FILE } from './branch-prep.mjs';
import { COMMIT_SHA } from './dotnet.mjs';
import { commitPatches, decide, failureComment, readOutputs, uncommitted } from './implement-plan.mjs';
import { branchName } from './implement-post.mjs';
import { runIfMain } from './lib/pull-request.mjs';
import { RUN_KINDS } from './lib/run-marker.mjs';
import { readUntrusted } from './lib/untrusted-file.mjs';
import { git } from './pr-lines.mjs';
import { findSecrets, knownSecrets } from './spec-post.mjs';

export const BUNDLE = 'commits.bundle';
const RUN_FOLDER = '.factory/run';
const OUTPUT_FILES = ['outcome.json', 'pr.md', 'comment.md'];
const IMPORTED = 'refs/factory/handover';

/** What give-work left out, by the reason it reports, with the problem the issue comment gives. No reason at all means lost. */
export const WITHHELD = {
  none: null,
  secret: 'its commits, PR description or comment looked like they held a secret',
  lost: 'it didn\'t hand any work over',
  unusable: 'its output files were missing or unusable, as the agent job\'s log says',
};

/** Bundles HEAD with all its history, so the other side needs nothing else. */
function bundle(repo, folder) {
  fs.mkdirSync(folder, { recursive: true });
  git(repo, ['bundle', 'create', '--quiet', path.join(folder, BUNDLE), 'HEAD']);
}

/**
 * Throws unless the file is a bundle. git takes the path as a repo to fetch from, so a folder, or a file
 * pointing at one, would make it run in a repo that the agent's job wrote.
 */
function checkBundle(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error(`${BUNDLE} isn't a plain file.`);
  const start = Buffer.alloc(16);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, start);
  } finally {
    fs.closeSync(fd);
  }
  if (!/^# v[23] git bundle\n/.test(start.toString('latin1'))) throw new Error(`${BUNDLE} isn't a git bundle.`);
}

/** Makes a repo holding the bundle's commits and returns the commit it carried. Checks out nothing. */
function unbundle(folder, repo) {
  checkBundle(path.join(folder, BUNDLE));
  if (fs.existsSync(repo) && fs.readdirSync(repo).length > 0) throw new Error(`${repo} isn't empty.`);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '--quiet', '--template=', '--initial-branch=main']);
  git(repo, ['fetch', '--quiet', '--no-tags', path.join(folder, BUNDLE), `HEAD:${IMPORTED}`]);
  // fetch.fsckObjects does nothing for a bundle in git 2.43.
  git(repo, ['fsck', '--no-dangling', '--no-progress']);
  return git(repo, ['rev-parse', '--verify', `${IMPORTED}^{commit}`]).trim();
}

export function giveBranch({ repo, folder }) {
  bundle(repo, folder);
  fs.copyFileSync(path.join(repo, INPUT_FILE), path.join(folder, 'input.md'));
}

export function takeBranch({ repo, folder, baseSha, issue }) {
  const head = unbundle(folder, repo);
  if (head !== baseSha) throw new Error(`The branch handed over is at ${head}, not the starting commit ${baseSha}.`);
  git(repo, ['checkout', '--quiet', '-B', branchName(issue), head]);
  git(repo, ['update-ref', '-d', IMPORTED]);
  fs.mkdirSync(path.join(repo, RUN_FOLDER), { recursive: true });
  fs.copyFileSync(path.join(folder, 'input.md'), path.join(repo, INPUT_FILE), fs.constants.COPYFILE_EXCL);
}

/** Fills the folder, unless something looks like a secret, and returns { withheld, dirty, lines }. */
export function giveWork({ repo, folder, baseSha, agentOutcome, secretValues }) {
  const result = (withheld, why) => ({ withheld, dirty, lines: why ? [`::error::Not handed over: ${why}.`] : ['Handed the work over.'] });
  const dirty = uncommitted(repo);
  fs.mkdirSync(folder, { recursive: true });
  // A bundle carries everything the starting commit's history doesn't have, and so does this range,
  // even when the agent rewrote history.
  const inCommits = findSecrets(commitPatches(repo, baseSha, 'HEAD'), secretValues);
  if (inCommits.length > 0) return result('secret', `the commits looked like they held ${[...new Set(inCommits)].join(' and ')}`);
  // take-work doesn't use the files of a run that failed.
  const outputs = agentOutcome === 'success' ? readOutputs(repo) : null;
  if (!outputs || outputs.problem) {
    bundle(repo, folder);
    return outputs ? result('unusable', outputs.problem) : result('none');
  }
  const files = OUTPUT_FILES.map(name => [name, readUntrusted(repo, `${RUN_FOLDER}/${name}`)]);
  const inText = findSecrets(files.map(([, text]) => text).join('\n'), secretValues);
  if (inText.length > 0) return result('secret', `the output files looked like they held ${[...new Set(inText)].join(' and ')}`);
  bundle(repo, folder);
  for (const [name, text] of files) fs.writeFileSync(path.join(folder, name), text, { flag: 'wx' });
  return result('none');
}

/** Imports the agent's work into a new repo and decides what to post. Returns decide's { plan, lines }. */
export function takeWork({ repo, folder, baseSha, runKind, agentOutcome, testsOutcome, withheld: reason, uncommitted: left, transcript = {} }) {
  const withheld = reason || 'lost';
  if (!Object.hasOwn(WITHHELD, withheld)) throw new Error(`The agent's job gave an unknown reason, "${withheld}".`);
  if (withheld === 'secret' || withheld === 'lost') {
    return {
      plan: { head: null, push: false, pr: null, comment: failureComment(WITHHELD[withheld], false, transcript), outcome: null },
      lines: [`::error::${WITHHELD[withheld]}.`],
    };
  }
  const head = unbundle(folder, repo);
  // HEAD without a checkout: decide reads the commit, and the working folder stays empty but for the outputs.
  git(repo, ['update-ref', '--no-deref', 'HEAD', head]);
  const outputs = () => {
    if (WITHHELD[withheld]) return { problem: WITHHELD[withheld] };
    fs.mkdirSync(path.join(repo, RUN_FOLDER), { recursive: true });
    for (const name of OUTPUT_FILES) {
      try {
        fs.writeFileSync(path.join(repo, RUN_FOLDER, name), readUntrusted(folder, name), { flag: 'wx' });
      } catch {
        return { problem: `${name} wasn't handed over as a plain file` };
      }
    }
    return readOutputs(repo);
  };
  // Anything but a plain "false" counts as uncommitted changes, so a missing answer makes a draft.
  return decide({ repo, baseSha, runKind, agentOutcome, testsOutcome, secretValues: [], transcript, outputs, dirty: () => left !== 'false' });
}

const COMMANDS = {
  'give-branch': ({ repo, folder }) => {
    giveBranch({ repo, folder });
    return ['Handed the prepared branch over.'];
  },
  'take-branch': ({ repo, folder, baseSha, issue }) => {
    takeBranch({ repo, folder, baseSha, issue });
    return [`Checked out ${branchName(issue)} at ${baseSha}.`];
  },
  'give-work': ({ repo, folder, baseSha, env }) => {
    const { withheld, dirty, lines } = giveWork({ repo, folder, baseSha, agentOutcome: env.AGENT_OUTCOME, secretValues: knownSecrets(env.SECRET_VALUES) });
    fs.appendFileSync(env.GITHUB_OUTPUT, `withheld=${withheld}\nuncommitted=${dirty}\n`);
    return lines;
  },
  'take-work': ({ repo, folder, baseSha, issue, env, planFile }) => {
    if (!planFile) throw new Error('take-work needs a plan file.');
    if (!RUN_KINDS.includes(env.FACTORY_RUN_KIND)) throw new Error(`FACTORY_RUN_KIND must be one of ${RUN_KINDS.join(', ')}, not "${env.FACTORY_RUN_KIND}".`);
    const { plan, lines } = takeWork({
      repo, folder, baseSha, runKind: env.FACTORY_RUN_KIND, agentOutcome: env.AGENT_OUTCOME, testsOutcome: env.TESTS_OUTCOME,
      withheld: env.WITHHELD, uncommitted: env.UNCOMMITTED, transcript: env,
    });
    fs.writeFileSync(planFile, `${JSON.stringify({ issue, ...plan }, null, 2)}\n`, { flag: 'wx' });
    return lines;
  },
};

await runIfMain(import.meta.url, env => {
  const [command, folder, planFile] = process.argv.slice(2);
  if (!Object.hasOwn(COMMANDS, command ?? '') || !folder) throw new Error(`Usage: implement-handover.mjs ${Object.keys(COMMANDS).join('|')} <folder> [plan file]`);
  if (!env.FACTORY_REPO || !path.isAbsolute(env.FACTORY_REPO)) throw new Error('FACTORY_REPO must be an absolute path.');
  if (command !== 'give-branch' && !COMMIT_SHA.test(env.FACTORY_BASE_SHA ?? '')) throw new Error(`FACTORY_BASE_SHA must be a full commit SHA, not "${env.FACTORY_BASE_SHA}".`);
  if (command.startsWith('take-') && !/^\d+$/.test(env.FACTORY_ISSUE ?? '')) throw new Error(`FACTORY_ISSUE must be an issue number, not "${env.FACTORY_ISSUE}".`);
  const lines = COMMANDS[command]({
    repo: env.FACTORY_REPO, folder: path.resolve(folder), baseSha: env.FACTORY_BASE_SHA, issue: Number(env.FACTORY_ISSUE), env, planFile,
  });
  // As with implement-plan.mjs, deciding is passing: the plan says how the run went.
  return { passed: true, lines };
});
