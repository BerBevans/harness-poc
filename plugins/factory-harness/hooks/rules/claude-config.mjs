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
        'and `claude --help` are allowed. If `claude` is only an argument to another program (a search or a folder), ' +
        'write it so that it doesn\'t name the program: the search pattern `[c]laude`, or the folder with a trailing ' +
        `slash (\`cd ~/src/claude/\`); \`command -v claude\` finds where it is. ${nextStep}`;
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
// command -v and -V only report where a program is; they run nothing. A wrapper option before it
// could take the word command as its value (env -vu command -v claude, sudo --prompt command ...),
// and the wrapper table can't say which do, so command -v counts only with no option before it.
// Returns the index of the first run that a lookup covers (every run after the command step), or
// Infinity. One pass, so a long run of command words stays linear.
function lookupFrom(runs) {
  const [first, firstStart] = runs[0] ?? [];
  const firstDash = first ? first.findIndex((w, i) => i > firstStart && w.startsWith('-')) : -1;
  for (let j = 0; j < runs.length - 1; j++) {
    const [all, start] = runs[j];
    if (all !== first || (firstDash !== -1 && firstDash < start)) continue;
    if (programName(all[start], w => w) !== 'command') continue;
    for (let i = start + 1; i < runs[j + 1][1]; i++) if (/^-[a-zA-Z]*[vV]/.test(all[i])) return j + 1;
  }
  return Infinity;
}

// Behind a wrapper, which word runs depends on which options take a value, and the wrapper table
// can't list them all (xargs --max-chars 100, sudo --user root --login, flock -c, env -S '-i ...').
// So when a command's program is a wrapper, any later word naming claude counts, as does a word in
// a string the wrapper splits (env -S), unless a step of the chain is command -v. A wrapper running
// another program with claude as an argument (timeout 5 grep claude) is denied too, deliberately.
const WRAPPER_NAMES = new Set(['env', 'sudo', 'doas', 'xargs', 'stdbuf', 'nice', 'timeout', 'nohup', 'setsid',
  'flock', 'time', 'exec', 'command', 'builtin']);
const lone = args => args.length === 1 && VERSION_OR_HELP.has(args[0]);

// The first word after a wrapper that names claude and isn't a lone --version or --help, also
// reading the parts of a string the wrapper may split (env -S). Positions, not copies, keep it linear.
function laterClaude(all, first) {
  const loneAfter = (list, k, rest) => list.length - k - 1 + rest === 1 && VERSION_OR_HELP.has(list[k + 1] ?? all[all.length - rest]);
  for (let i = first + 1; i < all.length; i++) {
    const rest = all.length - i - 1;
    if (isClaudeProgram(all[i]) && !(rest === 1 && VERSION_OR_HELP.has(all[i + 1]))) return all[i];
    // Any --name= value, since getopt takes an abbreviation (env --s='claude -p go').
    const split = all[i].match(/^(?:-[a-zA-Z]*S|--[a-zA-Z-]+=)(.+)$/s)?.[1] ?? (/\s/.test(all[i]) ? all[i] : null);
    if (split === null) continue;
    const parts = split.trim().split(/\s+/);
    const k = parts.findIndex((part, n) => isClaudeProgram(part) && !loneAfter(parts, n, rest));
    if (k >= 0) return parts[k];
  }
  return null;
}

function nestedClaude(command) {
  for (const words of parsedCommandWords(command)) {
    const runs = wrappedCommands(words, true);
    // Every claude step, not just the first (env -S 'claude --version' claude -p go).
    const lookup = lookupFrom(runs);
    const run = runs.find(([all, start], index) => index < lookup && isClaudeProgram(all[start]) && !lone(all.slice(start + 1)));
    // Always claude, even for the versions/<n> binary.
    if (run) return '`claude`';
    const [all, first] = runs[0] ?? [];
    if (all && WRAPPER_NAMES.has(programName(all[first], w => w)) && lookup === Infinity) {
      const later = laterClaude(all, first);
      if (later) return `\`${programName(later, w => w)}\` after \`${programName(all[first], w => w)}\``;
    }
    if (words.some(w => CLAUDE_PACKAGE.test(w))) return 'the `@anthropic-ai/claude-code` package';
  }
  return null;
}
