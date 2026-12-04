// In a factory run, blocks anything that keeps running after its tool call returns: the Bash tool's
// background option, and in a command &, coproc and process substitution (<(...), >(...)). Code built in
// the container can plant a symlink in the worktree while it runs, and the build wrapper removes links
// only when the container is done; so the agent reads only while nothing of its code is running.
// run-agent also sets CLAUDE_CODE_DISABLE_BACKGROUND_TASKS; this is the check that fails loudly if that
// stops working. Local sessions keep both.

import { asynchronousParts } from '../lib/command.mjs';
import { inContainer } from '../lib/dotnet.mjs';
import { nextStepAfterBlock } from '../lib/next-step.mjs';

export function check(change, context) {
  if (!inContainer(context.env)) return null;
  const blocked = change.background ? 'the background option' : change.tool === 'Bash' && change.command
    ? asynchronousParts(change.command)[0] : undefined;
  if (!blocked) return null;
  const what = blocked === 'the background option' ? blocked : `"${blocked}"`;
  return `Blocked: in a factory run, ${what} would leave a command running after the call returns, while ` +
    'the agent goes on reading. Run each command in the foreground and wait for it. ' + nextStepAfterBlock(context.env);
}
