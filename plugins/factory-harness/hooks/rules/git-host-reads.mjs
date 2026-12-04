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

// git commit's short options that take a value. After one, the rest of the cluster is its value.
const COMMIT_VALUE_LETTERS = new Set(['m', 'F', 't', 'C', 'c', 'S', 'u']);

function readsShortOption(arg) {
  for (const letter of arg.slice(1)) {
    if (letter === 'F' || letter === 't') return true;
    if (COMMIT_VALUE_LETTERS.has(letter)) return false;
  }
  return false;
}

/** The first reading option a git invocation uses, or null. Arguments after `--` are paths. */
export function readingOption({ subcommand, args }) {
  const end = args.indexOf('--');
  for (const arg of end < 0 ? args : args.slice(0, end)) {
    if (arg.startsWith('--') && readsLongOption(arg)) return arg;
    if (subcommand === 'commit' && /^-[^-]/.test(arg) && readsShortOption(arg)) return arg;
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
