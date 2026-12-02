// Blocks git and gh commands that rewrite shared history, push to the protected branch,
// throw away uncommitted work, or merge without the reviewer. Branch protection is the
// server-side backstop; this is the fast feedback.
//
// It also blocks git's --output option, on every subcommand: `git log --output=<file>` writes its
// output to any path, as an option rather than a redirect, so neither Claude Code's redirect check nor
// the other rules see the target. A commit message written over .git/config would plant a filter that
// the next `git add` runs on the host. git refuses abbreviations of it (git 2.43).

import path from 'node:path';
import { gitInvocations, hasShortFlag, invocationsOf } from '../lib/command.mjs';
import { nextStepAfterBlock } from '../lib/next-step.mjs';

const PROTECTED_BRANCHES = new Set(['main', 'master']);
const isOption = arg => arg.startsWith('-');
const discardsEverything = arg => ['.', ':/', '*', ':(top)'].includes(arg);

function checkPush(args, currentBranch) {
  if (args.some(a => /^--(force|force-with-lease|force-if-includes)(=|$)/.test(a)) || hasShortFlag(args, 'f')) {
    return 'force pushing rewrites history a resumed run depends on';
  }
  if (args.includes('--mirror')) return '`git push --mirror` force-updates every ref';
  if (args.includes('--delete') || hasShortFlag(args, 'd')) return 'deleting a remote branch';

  const refspecs = args.filter(a => !isOption(a)).slice(1);
  if (refspecs.some(r => r.startsWith('+'))) return 'a `+` refspec force pushes';
  if (refspecs.some(r => r.startsWith(':'))) return 'an empty-source refspec deletes a remote branch';
  if (args.includes('--all')) return '`git push --all` pushes main as well';

  const destinations = refspecs.map(r => r.split(':').pop().replace(/^refs\/heads\//, ''));
  const pushesCurrentBranch = destinations.length === 0 || destinations.includes('HEAD');
  const pushesProtected = destinations.some(d => PROTECTED_BRANCHES.has(d))
    || (pushesCurrentBranch && PROTECTED_BRANCHES.has(currentBranch() ?? ''));
  if (pushesProtected) return 'pushing to main bypasses review; push a feature branch and open a PR';

  return null;
}

function checkLocal(subcommand, args) {
  if (subcommand === 'reset' && args.includes('--hard')) return '`git reset --hard` throws away uncommitted work';
  if (subcommand === 'clean' && (args.includes('--force') || hasShortFlag(args, 'f'))) {
    return '`git clean -f` deletes untracked files';
  }
  if (subcommand === 'checkout' && args.some(discardsEverything)) return '`git checkout .` throws away uncommitted work';
  if (subcommand === 'restore' && args.some(discardsEverything)) {
    const onlyUnstages = args.includes('--staged') && !args.includes('--worktree') && !hasShortFlag(args, 'W');
    if (!onlyUnstages) return '`git restore .` throws away uncommitted work';
  }
  if (subcommand === 'branch' && (hasShortFlag(args, 'D') || (args.includes('--delete') && args.includes('--force')))) {
    return 'force-deleting a branch can lose unmerged work';
  }
  if (subcommand === 'filter-branch' || subcommand === 'filter-repo') return 'rewriting history';
  return null;
}

export function check(change, context) {
  if (!change.command) return null;
  const nextStep = nextStepAfterBlock(context.env);
  const blocked = why => `Blocked: ${why}. ${nextStep}`;

  for (const git of gitInvocations(change.command)) {
    if (git.unknownOption) {
      return blocked(`"${git.unknownOption}" isn't on the guard's list of git's global options, so it can't tell which git ` +
        'subcommand runs. If git accepts it, the guard\'s list needs it added. The guard checks the word git wherever it ' +
        'appears, so if this isn\'t a git call (grep -rn git --include=...), put the other program\'s options before the word git');
    }
    if (git.args.some(a => /^--output(=|$)/.test(a))) {
      return blocked('git\'s --output option writes a file the guard can\'t check; read the output instead, or redirect it ' +
        'into the repo with >');
    }
    const directory = path.resolve(change.cwd ?? '.', git.directory ?? '.');
    const reason = git.subcommand === 'push'
      ? checkPush(git.args, () => context.currentBranch(directory))
      : checkLocal(git.subcommand, git.args);
    if (reason) return blocked(reason);
  }

  if (invocationsOf(change.command, 'gh').some(args => args[0] === 'pr' && args[1] === 'merge')) {
    return blocked('merging is the reviewer\'s decision, not the implementer\'s');
  }

  return null;
}
