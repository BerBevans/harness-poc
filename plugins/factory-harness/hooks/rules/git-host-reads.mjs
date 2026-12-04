// In a factory run, blocks the git options that read a file the guard can't check into git: a commit
// message or template (-F/--file, -t/--template) and a pathspec or revision list (--pathspec-from-file,
// --stdin, which with a redirect reads any host file). What they read can reach a pushed commit or,
// through git's error messages, the agent's context. Their path isn't checked, since code built in the
// container can plant a symlink in the worktree; the implementer commits with -m instead.
// Local sessions keep them: people write commit messages to a scratch file and use -F.

import { gitInvocations } from '../lib/command.mjs';
import { inContainer } from '../lib/dotnet.mjs';
import { nextStepAfterBlock } from '../lib/next-step.mjs';

const READING_OPTIONS = ['file', 'template', 'pathspec-from-file', 'stdin'];

// git takes any unambiguous prefix of a long option, so a prefix of a reading option counts too.
const readsLongOption = arg => {
  const name = arg.slice(2).split('=')[0];
  return name !== '' && READING_OPTIONS.some(option => option.startsWith(name));
};

// Subcommands whose options git reads anywhere on the line, with the options whose value can be the
// next word. A value is skipped, so a message such as "- Add the template" isn't read as options. For
// these the scan doesn't stop at `--`: an option the table misses (an abbreviation such as `--trail`, a
// cluster such as checkout's `-qb`) can take `--` as its value, so a word after it may still be an
// option. A path after `--` that looks like a reading option is blocked too. -S and -u take only attached values.
const VALUE_OPTIONS = {
  commit: ['-m', '-F', '-C', '-c', '-t', '--message', '--file', '--author', '--date', '--reuse-message',
    '--reedit-message', '--fixup', '--squash', '--template', '--cleanup', '--trailer', '--pathspec-from-file'],
  add: ['--chmod', '--pathspec-from-file'],
  rm: ['--pathspec-from-file'],
  checkout: ['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file'],
};

// Subcommands that cut the line at the first `--` before reading any option (setup_revisions), so what
// follows is paths. Every other subcommand is checked word by word, `--` or not. log and show aren't here:
// they read some options first, so `-L` or `--decorate-refs` can take `--` as a value (git 2.43:
// `git log -L -- --stdin` read stdin).
const CUT_AT_DOUBLE_DASH = new Set(['diff', 'rev-list']);

// git commit's short options that take a value: the rest of a cluster, or the next word at its end.
const COMMIT_VALUE_LETTERS = new Set(['m', 'F', 't', 'C', 'c', 'S', 'u']);
const NEXT_WORD_LETTERS = new Set(['m', 'F', 't', 'C', 'c']);

/** For a commit cluster such as -aF: { reads } if it holds -F or -t, and whether the next word is its value. */
function commitCluster(arg) {
  for (const [i, letter] of [...arg.slice(1)].entries()) {
    if (letter === 'F' || letter === 't') return { reads: true };
    if (COMMIT_VALUE_LETTERS.has(letter)) return { reads: false, takesNext: i === arg.length - 2 && NEXT_WORD_LETTERS.has(letter) };
  }
  return { reads: false, takesNext: false };
}

/**
 * The first reading option a git invocation uses, or null. For diff and rev-list, the first `--`
 * ends the options (git cuts the line there before reading them); for every other subcommand every word
 * is checked, since an option can take `--` as its value (`stash push -m --`).
 */
export function readingOption({ subcommand, args }) {
  const values = VALUE_OPTIONS[subcommand];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      if (CUT_AT_DOUBLE_DASH.has(subcommand)) return null;
      continue;
    }
    if (arg.startsWith('--')) {
      if (readsLongOption(arg)) return arg;
      if (values?.includes(arg)) i++;
    } else if (subcommand === 'commit' && /^-[A-Za-z]/.test(arg)) {
      const cluster = commitCluster(arg);
      if (cluster.reads) return arg;
      if (cluster.takesNext) i++;
    } else if (values?.includes(arg)) {
      i++;
    }
  }
  return null;
}

export function check(change, context) {
  if (!change.command || !inContainer(context.env)) return null;
  for (const git of gitInvocations(change.command)) {
    const option = readingOption(git);
    if (option) {
      return `Blocked: in a factory run, git's "${option}" reads a file into git that the guard can't check; the implementer commits with -m and names paths as arguments. ` +
        nextStepAfterBlock(context.env);
    }
  }
  return null;
}
