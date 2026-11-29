// Protects the configuration that loads these hooks. Claude Code's file watcher applies
// settings changes mid-session, so a write here could switch the guardrails off at once.
// Session data the agent legitimately writes (memory, plans, todos) stays writable.

import { expandHome, isUnder, normalisePath, pathForms, segments } from '../lib/paths.mjs';
import {
  commandWriteTargets, foreignShellLines, invocationsOf, parsedCommandWords, parsedTexts, programName, wrappedCommands,
} from '../lib/command.mjs';
import { nextStepAfterBlock } from '../lib/next-step.mjs';

const WRITABLE_SESSION_FOLDERS = new Set(['projects', 'plans', 'todos']);
const CONFIG_SUBCOMMANDS = new Set(['plugin', 'plugins', 'config', 'mcp']);

function claudeConfigFolders(context) {
  const folders = [`${normalisePath(context.home)}/.claude`];
  if (context.env.CLAUDE_CONFIG_DIR) folders.push(expandHome(context.env.CLAUDE_CONFIG_DIR, context.home).replace(/\/$/, ''));
  return folders;
}

export function isProtectedClaudePath(normalisedPath, context) {
  if (normalisedPath === `${normalisePath(context.home)}/.claude.json`) return true;
  return claudeConfigFolders(context).some(folder => {
    if (!isUnder(normalisedPath, folder)) return false;
    const [firstPart] = segments(normalisedPath.slice(folder.length));
    return !WRITABLE_SESSION_FOLDERS.has(firstPart);
  });
}

export function check(change, context) {
  const nextStep = nextStepAfterBlock(context.env);
  const blocked = what => `Blocked: ${what}. Claude's configuration loads the factory's guardrails and is human-owned. ${nextStep}`;

  if (change.isWrite) {
    const path = change.paths.find(p => isProtectedClaudePath(p, context));
    if (path) return blocked(`${path} is user-level Claude configuration`);
  }

  const commandTexts = change.command ? [change.command, ...parsedTexts(change.command)] : [];
  if ([...commandTexts, change.addedText].some(text => /disableAllHooks/i.test(text))) {
    return blocked('disableAllHooks would switch off every hook');
  }

  if (change.command) {
    const target = commandWriteTargets(change.command).find(t => pathForms(t, context, change.cwd).some(p => isProtectedClaudePath(p, context)));
    if (target) return blocked(`${target} is user-level Claude configuration`);

    const configCommand = invocationsOf(change.command, 'claude').find(args => CONFIG_SUBCOMMANDS.has(args[0]?.toLowerCase()));
    if (configCommand) return blocked(`\`claude ${configCommand[0]}\` changes which plugins, settings or servers load`);
    // --settings loads a settings file or JSON that can switch hooks off (disableAllHooks behind a
    // JSON escape), and --setting-sources leaves out the user's settings. Bash is read by the parser
    // alone, so a here-document that mentions the options (a commit message) is data, not a command.
    // Lines it gives to pwsh or cmd get the text reading, since the bash parser may not read them.
    const claudeArgs = change.tool !== 'Bash' ? invocationsOf(change.command, 'claude') : [
      ...parsedCommandWords(change.command).map(words => words.slice(words.findIndex(w => programName(w, w => w) === 'claude') + 1 || words.length)),
      ...foreignShellLines(change.command).flatMap(line => invocationsOf(line, 'claude')),
    ];
    const settingsOption = claudeArgs.flat().find(arg => /^--settings?(-sources)?(=|$)/.test(arg));
    if (settingsOption) return blocked(`\`claude ${settingsOption.split('=')[0]}\` changes which settings load`);

    const nested = nestedClaude(change.command);
    if (nested) {
      return `Blocked: ${nested} would start another Claude session, which runs without these guardrails (one ` +
        'started without --plugin-dir loads no guard at all). Do the work in this session; `claude --version` ' +
        `and \`claude --help\` are allowed. ${nextStep}`;
    }
  }

  return null;
}

// A nested Claude session, read by the parser: claude (or a path whose folder is claude, as the
// native install's versions/<n> binary is) where a command runs, through wrappers, at any depth;
// and the npm package named anywhere a command reads it (npx @anthropic-ai/claude-code, node
// .../@anthropic-ai/claude-code/cli.js). Only a lone --version or --help is allowed.
const VERSION_OR_HELP = new Set(['--version', '-v', '--help', '-h']);
// The package as a whole word: a spec (@anthropic-ai/claude-code@2.1.0) or a path into it, not a
// mention inside a script or a search pattern.
// Anchored at the end, so a version range (@^2.1) or a substituted root ("$(npm root -g)/...") counts.
const CLAUDE_PACKAGE = /(^|[/=:)@])@anthropic-ai\/claude-code([@/][^\s'"]*)?$/i;
const isClaudeProgram = word => programName(word, w => w) === 'claude' || /(^|\/)claude\/versions\/[^/]+$/.test(word.replace(/\\/g, '/'));
// command -v and -V only report where a program is; they run nothing. Read from the wrapper chain's
// own positions, so a wrapper option's value (env -u command -v claude) can't pass for command.
function onlyLooksUp(runs, index) {
  return runs.slice(0, index).some(([all, start], j) => programName(all[start], w => w) === 'command' &&
    all.slice(start + 1, runs[j + 1][1]).some(w => /^-[a-zA-Z]*[vV]/.test(w)));
}

// The wrapper chains a command could run, read two ways. The shared wrapper table lists the options
// that take a value; one it doesn't list (xargs --max-chars 100, stdbuf --output L, sudo -Eu root)
// would make its value read as the program and hide what follows. So the words are also read with
// every long option, or cluster of short ones, taking the next word as its value unless that word is
// itself an option (joined as --opt=value, which the table then skips). Two readings, so it stays
// linear in the command's length.
const MAY_TAKE_VALUE = /^(--[^=]+|-[a-zA-Z]{2,})$/;
function withValuesJoined(words) {
  const joined = [];
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1];
    if (MAY_TAKE_VALUE.test(words[i]) && words[i] !== '--' && next !== undefined && !next.startsWith('-')) {
      joined.push(`${words[i]}=${next}`);
      i++;
    } else joined.push(words[i]);
  }
  return joined;
}
const chains = words => [wrappedCommands(words), wrappedCommands(withValuesJoined(words))];

function nestedClaude(command) {
  for (const words of parsedCommandWords(command)) {
    const run = chains(words).map(runs => runs.find(([all, start], index) => isClaudeProgram(all[start]) && !onlyLooksUp(runs, index)))
      .find(Boolean);
    if (run) {
      const [all, start] = run;
      const args = all.slice(start + 1);
      if (!(args.length === 1 && VERSION_OR_HELP.has(args[0]))) return `\`${programName(all[start], w => w)}\``;
    }
    if (words.some(w => CLAUDE_PACKAGE.test(w))) return 'the `@anthropic-ai/claude-code` package';
  }
  return null;
}
