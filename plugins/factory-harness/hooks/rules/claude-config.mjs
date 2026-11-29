// Protects the configuration that loads these hooks. Claude Code's file watcher applies
// settings changes mid-session, so a write here could switch the guardrails off at once.
// Session data the agent legitimately writes (memory, plans, todos) stays writable.

import { expandHome, isUnder, normalisePath, pathForms, segments } from '../lib/paths.mjs';
import { commandWriteTargets, foreignShellLines, invocationsOf, parsedCommandWords, parsedTexts, programName } from '../lib/command.mjs';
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
  }

  return null;
}
