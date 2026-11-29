// Blocks PowerShell, cmd and Windows programs. All development here is on Linux, so nothing needs
// them, and they are what the bash parser can't read: the PowerShell tool, pwsh, powershell and cmd
// started from bash, PowerShell and batch scripts, and Windows executables (which WSL interop runs).
// A name check can be got round (interop runs a Windows program under any name, and a name built
// at runtime isn't known here), so the sandbox and the factory roles' allow lists are the controls;
// this is the fast feedback.

import { parsedCommandWords, parsedTexts, wrappedCommands } from '../lib/command.mjs';
import { nextStepAfterBlock } from '../lib/next-step.mjs';

// Bash is read by the parser alone here: the guard denies bash it can't read, and the text reading
// takes node -e scripts and here-document lines for commands. A word naming one of these programs
// or scripts, by its last path part, is blocked wherever bash reads it as a word, so a program
// started through find -exec, watch or a shell's -c line is caught too.
const WINDOWS_NAME = /^(?:(?:pwsh(?:-preview)?|powershell|cmd)(?:\.exe)?|.+\.(?:exe|ps1|psm1|bat|cmd))$/i;
// A program run from a Windows drive, which WSL mounts under /mnt.
const WINDOWS_DRIVE = /^\/mnt\/[a-z]\//i;

const lastPart = word => word.split('/').pop();
// The word, and the value of NAME=value or --option=value.
const candidates = word => [word, word.slice(word.indexOf('=') + 1), word.slice(word.lastIndexOf('=') + 1)];

const isWindowsName = word => WINDOWS_NAME.test(lastPart(word));

function namedProgram(command) {
  const named = parsedTexts(command).flatMap(candidates).find(isWindowsName);
  if (named) return `\`${lastPart(named)}\``;
  for (const words of parsedCommandWords(command)) {
    const run = wrappedCommands(words).find(([all, start]) => WINDOWS_DRIVE.test(all[start]));
    if (run) return `a program on a Windows drive (\`${run[0][run[1]]}\`)`;
  }
  return null;
}

const block = (what, env) =>
  `Blocked: ${what}. Nothing here uses PowerShell, cmd or Windows programs: everything is Linux, so use bash, ` +
  `or a node script for anything longer. If the name only appears as text (a search or a message), leave it out. ` +
  nextStepAfterBlock(env);

/** Returns a denial reason, or null. */
export function check(change, context) {
  if (change.tool === 'PowerShell') return block('the PowerShell tool', context.env);
  if (!change.command) return null;
  const named = namedProgram(change.command);
  return named ? block(named, context.env) : null;
}
