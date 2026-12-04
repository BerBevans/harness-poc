// Text-level parsing of shell commands (bash and PowerShell). This is pattern matching,
// not a shell parser: it catches the ordinary spellings and CI catches the rest. The plugin is
// moving onto the bash parser in shell-parse.mjs in slices; until then the parser's reading is
// added alongside these (a union, so it can only block more), and these are frozen except for
// regressions.

import { parseShell } from './shell-parse.mjs';

// Shells whose -c (or -Command) argument is itself a command line.
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);
const MAX_DEPTH = 4;

// Splits on ;, |, &, &&, || and newlines that aren't inside quotes. An & next to a redirect
// (2>&1, &>file, >&2) isn't a separator. With `backslashEscapes` (bash), a backslash escapes the
// next character; without (PowerShell and cmd, where it separates path parts), it's ordinary.
function splitOutsideQuotes(command, backslashEscapes) {
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (backslashEscapes && quote === '"' && char === '\\') { current += char + (command[++i] ?? ''); continue; }
    if (quote) { if (char === quote) quote = null; current += char; continue; }
    if (backslashEscapes && char === '\\') { current += char + (command[++i] ?? ''); continue; }
    // $$ is the shell's process ID, so a quote after it is a plain one ($$'x' is the PID, then 'x').
    if (backslashEscapes && char === '$' && command[i + 1] === '$') { current += '$$'; i++; continue; }
    // bash's $'...', where a backslash escapes the next character, \' included.
    if (backslashEscapes && char === '$' && command[i + 1] === "'") {
      let end = i + 2;
      while (end < command.length && command[end] !== "'") end += command[end] === '\\' ? 2 : 1;
      current += command.slice(i, end + 1);
      i = end;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    const separatingAmpersand = char === '&' && !/[<>]/.test(command[i - 1] ?? '') && command[i + 1] !== '>';
    if (char === ';' || char === '|' || char === '\n' || separatingAmpersand) {
      parts.push(current);
      current = '';
      if (command[i + 1] === char) i++;
      continue;
    }
    current += char;
  }
  return [...parts, current];
}

// The bodies of $(...), <(...), >(...) and backtick substitutions, which run as commands of their own.
const substitutions = command =>
  [...command.matchAll(/[$<>]\(((?:[^()]|\([^()]*\))*)\)|`([^`]*)`/g)].map(match => match[1] ?? match[2]);

/**
 * Every simple command in a command line: split on separators outside quotes, with subshell and
 * group brackets stripped, substitutions lifted out, and `bash -c '...'` (and the like) followed.
 * Throws when shells nest deeper than MAX_DEPTH, so the guard fails closed.
 */
export function splitSegments(command, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error(`the command nests commands more than ${MAX_DEPTH} deep`);
  const segments = [];
  for (const body of substitutions(command)) segments.push(...splitSegments(body, depth + 1));
  // The hook can't tell which shell will run the line, so it splits it both ways and checks every
  // part: an extra part only ever blocks more.
  const parts = new Set([...splitOutsideQuotes(command, true), ...splitOutsideQuotes(command, false)]);
  for (const part of parts) {
    const segment = part.trim().replace(/^(?:[({]\s*)+/, '').replace(/(?:\s*[)}])+$/, '').trim();
    if (!segment) continue;
    segments.push(segment);
    for (const tokens of tokenisations(segment)) segments.push(...nestedShellCommands(tokens, depth));
  }
  return segments;
}

// -c anywhere in a short-option cluster (bash -lc, sh -ec), pwsh -Command, or cmd /c. The
// argument after every such option is followed: pwsh -NonInteractive matches too, and following
// its neighbour as a command is harmless.
function nestedShellCommands(tokens, depth) {
  const shell = tokens.findIndex(t => SHELLS.has(programName(t)));
  if (shell < 0) return [];
  return tokens.flatMap((t, i) => i > shell && tokens[i + 1] && /^(-[a-z]*c[a-z]*|\/c)$/i.test(t)
    ? splitSegments(unquote(tokens[i + 1]), depth + 1) : []);
}

// A word is quoted and unquoted parts run together, as in bash: `-c user.name='a b'` is one word.
// An escaped quote (\' in bash, `' in PowerShell) and a quote with no closing quote are ordinary
// characters, so they never start a quoted part.
export const tokenise = segment =>
  segment.match(/(?:\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|'[^']*'|\\["'\\]|`["'`]|[^\s"']|["'])+/g) ?? [];

// The older reading, where a quote counts only at the start of a word. An apostrophe in prose (a
// here-document body, "the docs' examples") makes the reading above swallow the words after it, a
// real command among them, so the rules check every segment both ways: an extra reading only ever
// blocks more.
const wordStartTokenise = segment => segment.match(/"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g) ?? [];
export function tokenisations(segment) {
  const joined = tokenise(segment);
  const wordStart = wordStartTokenise(segment);
  return JSON.stringify(joined) === JSON.stringify(wordStart) ? [joined] : [joined, wordStart];
}

// bash's $'...' escapes: \n and the like, \xHH, \uHHHH, \UHHHHHHHH and octal \NNN.
const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
export const ansiC = body => body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|[\s\S])/g,
  (_, e) => /^[xuU]./.test(e) ? String.fromCodePoint(parseInt(e.slice(1), 16))
    : /^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8)) : ANSI_ESCAPES[e] ?? e);

const WORD_PART = /\$'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|'([^']*)'|\\([\s\S])|[\s\S]/g;
const readWord = (token, bash) => token.replace(WORD_PART, (part, ansi, doubled, single, escaped) => {
  if (ansi !== undefined) return ansiC(ansi);
  if (doubled !== undefined) return doubled.replace(/\\(["\\$`])/g, '$1');
  if (single !== undefined) return single;
  return escaped !== undefined && bash ? escaped : part;
});

// Removes the quotes from every quoted part. Inside double quotes, bash unescapes \", \\, \$ and \`.
// A backslash outside quotes stays, since in PowerShell and in Windows paths it's a character.
export const unquote = token => readWord(token, false);
// The word as bash reads it, where a backslash outside quotes escapes the next character: re\set is reset.
export const bashWord = token => readWord(token, true);

const isOption = token => /^-/.test(token);
const isEnvAssignment = token => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);

// "C:/Program Files/Git/cmd/git.exe" -> "git"
export const programName = (token, read = unquote) =>
  read(token.replace(/^[({]+/, '')).replace(/\\/g, '/').split('/').pop().replace(/\.exe$/i, '').toLowerCase();

/** Every invocation of a program in the command, as its argument lists read by `read` (unquoted by default). */
export function invocationsOf(command, program, read = unquote) {
  const found = [];
  for (const segment of splitSegments(command)) {
    for (const tokens of tokenisations(segment)) {
      const index = tokens.findIndex(t => programName(t, read) === program);
      if (index >= 0) found.push(tokens.slice(index + 1).map(read));
    }
  }
  for (const words of parsedCommandWords(command)) {
    const index = words.findIndex(w => programName(w, w => w) === program);
    if (index >= 0) found.push(words.slice(index + 1));
  }
  return found;
}

/**
 * Bash's own reading of the command: every simple command at any depth, as the words bash passes
 * (quotes removed, $'...' decoded), following `bash -c '...'` and the like as splitSegments does.
 * Nothing for a line the parser can't read (parseError says why, and the guard denies such bash);
 * nesting deeper than MAX_DEPTH throws, so the guard fails closed.
 */
export const parsedCommandWords = command => parsedCommands(command).map(c => c.words);

/**
 * The same reading with each simple command's assignments (`NAME=value`) and redirection targets
 * as well as its words. Here-document delimiters aren't targets; their bodies are data.
 */
export function parsedCommands(command, depth = 0, seen = new Set()) {
  if (depth > MAX_DEPTH) throw new Error(`the command nests commands more than ${MAX_DEPTH} deep`);
  const { commands } = parse(command);
  return (commands ?? []).flatMap(c => {
    const words = c.words.map(w => w.value);
    const assignments = c.assignments.map(a => `${a.name}=${a.value.value}`);
    const redirectTargets = c.redirects.filter(r => !r.heredoc).map(r => r.target.value);
    return [{ words, assignments, redirectTargets },
      ...unreadLines(words, seen).flatMap(({ line }) => parsedCommands(line, depth + 1, seen))];
  });
}

/**
 * The words bash reads outside any simple command (for and case lists, [[ ]], array values), at
 * every depth: data rather than commands, but text a command can act on.
 */
function parsedData(command, depth = 0, seen = new Set()) {
  if (depth > MAX_DEPTH) throw new Error(`the command nests commands more than ${MAX_DEPTH} deep`);
  const { commands, data } = parse(command);
  return [...(data ?? []).map(w => w.value),
    ...(commands ?? []).flatMap(c => unreadLines(c.words.map(w => w.value), seen).flatMap(({ line }) => parsedData(line, depth + 1, seen)))];
}

/** Every word, assignment, redirection target and data word in bash's reading, for the rules that scan text. */
export const parsedTexts = command =>
  [...parsedCommands(command).flatMap(c => [...c.words, ...c.assignments, ...c.redirectTargets]), ...parsedData(command)];

/**
 * The constructs that leave something running after bash returns or alongside the command (&, coproc,
 * <(...), >(...)), in the command and in every bash -c line inside it.
 */
export function asynchronousParts(command, depth = 0, seen = new Set()) {
  if (depth > MAX_DEPTH) throw new Error(`the command nests commands more than ${MAX_DEPTH} deep`);
  const { commands, asynchronous } = parse(command);
  return [...(asynchronous ?? []),
    ...(commands ?? []).flatMap(c => unreadLines(c.words.map(w => w.value), seen).flatMap(({ line }) => asynchronousParts(line, depth + 1, seen)))];
}

/**
 * Why the bash parser can't read the command, or a bash -c line inside it, or null when it can.
 * Lines given to pwsh, powershell or cmd aren't bash, so they're left to the text rules.
 */
export function parseError(command, depth = 0, seen = new Set()) {
  if (depth > MAX_DEPTH) return `the command nests commands more than ${MAX_DEPTH} deep`;
  const { commands, error } = parse(command);
  if (error) return error;
  for (const c of commands ?? []) {
    for (const { shell, line } of unreadLines(c.words.map(w => w.value), seen)) {
      const nested = NOT_BASH.has(shell) ? null : parseError(line, depth + 1, seen);
      if (nested) return nested;
    }
  }
  return null;
}

// Each rule parses the same command, so the parser's result is kept for the last few commands.
const parsed = new Map();
function parse(command) {
  if (!parsed.has(command)) {
    if (parsed.size > 50) parsed.clear();
    try {
      const { commands, data, asynchronous } = parseShell(command);
      parsed.set(command, { commands, data, asynchronous });
    } catch (error) { parsed.set(command, { error: error.message }); }
  }
  return parsed.get(command);
}

const NOT_BASH = new Set(['pwsh', 'powershell', 'cmd']);

/** The lines a bash command gives to pwsh, powershell or cmd, which the bash parser can't be trusted to read. */
export const foreignShellLines = command => parsedCommandWords(command)
  .flatMap(words => nestedShellCommandLines(words).filter(({ shell }) => NOT_BASH.has(shell)).map(({ line }) => line));

// The command line given to a shell's -c (as nestedShellCommands follows it), with the name of the
// nearest shell before it (pwsh -Command bash -c '...' gives bash the line), and the lines that
// string runners give to a shell.
function nestedShellCommandLines(words) {
  const lines = [];
  let shell = null;
  words.forEach((w, i) => {
    if (shell && words[i + 1] !== undefined && /^(-[a-z]*c[a-z]*|\/c)$/i.test(w)) lines.push({ shell, line: words[i + 1] });
    const name = programName(w, w => w);
    if (SHELLS.has(name)) shell = name;
  });
  for (const [all, start] of wrappedCommands(words, true)) lines.push(...stringRunnerLines(all, start));
  return lines;
}

// The nested lines in a command's words that this reading hasn't read yet, at any depth. One line
// can be reached through several (su -c x reads x as the -c value and as one of su's words, and
// su -c' x' reaches the next level through both), and reading it each time would double the work
// at every level. A line given to pwsh or cmd stays apart, since it gets the text reading.
function unreadLines(words, seen) {
  return nestedShellCommandLines(words).filter(({ shell, line }) => {
    const key = `${NOT_BASH.has(shell)} ${line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// Programs that hand a string to a shell, read where a command runs or, behind a program that
// isn't a listed wrapper, as a later word. su, runuser, script and flock run their -c or --command
// value (su's --session-command too): getopt permutes, so the option may come after the user or
// the file, takes any unique prefix of the long name, and a cluster takes the rest of the word as
// the value (su -lc 'cmd', script -qccmd). Every such option counts, so a cluster where an earlier
// letter takes the value (su -sc) is read as well: an extra line only ever blocks more.
// su and runuser also give the user's shell every word after the user name (the man page's
// "additional arguments"), and bash -c runs its first word that isn't one of bash's own options,
// so su root -c -- 'cmd' and su root -- -c -e -u 'cmd' run cmd. Past su's --, or with
// POSIXLY_CORRECT set, those are bash's options, not su's, so no option table says which word runs:
// every word of su and runuser is a line too (the user name and option values read as one-word
// commands). runuser -u user -- cmd runs cmd itself, without a shell; a later word reads that.
const COMMAND_OPTION_RUNNERS = new Set(['su', 'runuser', 'script', 'flock']);
const COMMAND_OPTIONS = ['command', 'session-command'];
function stringRunnerLines(all, start) {
  const shell = programName(all[start], w => w);
  if (shell === 'watch') {
    const line = watchLine(all, start);
    return line === null ? [] : [{ shell, line }];
  }
  if (!COMMAND_OPTION_RUNNERS.has(shell)) return [];
  const lines = [];
  for (let i = start + 1; i < all.length; i++) {
    const long = all[i].match(/^--([a-z-]+)(=[\s\S]*)?$/);
    const short = all[i].match(/^-[a-zA-Z]*?c([\s\S]*)$/);
    let line;
    if (long && COMMAND_OPTIONS.some(o => o.startsWith(long[1]))) line = long[2] === undefined ? all[i + 1] : long[2].slice(1);
    else if (short) line = short[1] || all[i + 1];
    if (line !== undefined) lines.push({ shell, line });
    if (shell === 'su' || shell === 'runuser') lines.push({ shell, line: all[i] });
  }
  return lines;
}

// watch joins the words after its options and gives them to sh -c; with -x it runs them itself, and
// reading the joined line then too only blocks more. Its options (procps-ng 4): -n/--interval and
// -q/--equexit take a value, -d/--differences an optional one in the same word, and option reading
// stops at the first word that isn't one.
function watchLine(all, start) {
  let i = start + 1;
  for (; i < all.length && /^-./.test(all[i]); i++) {
    const word = all[i];
    if (word === '--') { i++; break; }
    if (word.startsWith('--')) {
      if (!word.includes('=') && ['interval', 'equexit'].some(o => o.startsWith(word.slice(2)))) i++;
      continue;
    }
    const letter = word.match(/[dnq]/)?.[0];
    if (letter !== 'd' && letter !== undefined && word.indexOf(letter) === word.length - 1) i++;
  }
  return i < all.length ? all.slice(i).join(' ') : null;
}

// git's global options (git.c handle_options), kept the same as the workstation guard's lists, which
// workstation/claude/git-global-options.test.mjs checks against the real git. git matches them
// exactly and rejects any other, so an option missing here is reported as unknown rather than
// skipped: a value-taking option added in a newer git would otherwise hide the subcommand.
// Options that take their value as the next word, e.g. `git -C dir commit`:
export const GIT_OPTS_WITH_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env',
  '--super-prefix', '--attr-source', '--shallow-file']);
export const GIT_FLAG_OPTS = new Set(['-p', '-P', '--paginate', '--no-pager', '--bare', '--no-replace-objects',
  '--literal-pathspecs', '--no-literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
  '--no-optional-locks', '--no-lazy-fetch', '--no-advice', '--exec-path', '--html-path', '--man-path', '--info-path']);
export const GIT_ATTACHED_OPTS = ['--git-dir=', '--work-tree=', '--namespace=', '--config-env=', '--super-prefix=',
  '--attr-source=', '--exec-path=', '--list-cmds='];
// These end option parsing: git runs `git help` or `git version` with whatever follows.
export const GIT_HELP_OPTS = { '-h': 'help', '--help': 'help', '-v': 'version', '--version': 'version' };

/**
 * Every git invocation: { subcommand, args, directory, configs, unknownOption }. directory is the -C
 * value, if any. configs are the -c and --config-env values (`key=value`), up to the subcommand.
 * unknownOption is a global option git may not know, after which the subcommand can't be told;
 * subcommand is then ''. Each invocation is read twice, as written and as bash reads it (g\it re\set),
 * since the hook can't tell which shell runs the line: an extra reading only ever blocks more.
 */
export function gitInvocations(command) {
  const readings = [...invocationsOf(command, 'git'), ...invocationsOf(command, 'git', bashWord)];
  const distinct = [...new Map(readings.map(tokens => [JSON.stringify(tokens), tokens])).values()];
  return distinct.map(gitInvocation);
}

/** One git invocation, from the words after `git`, in the shape gitInvocations returns. */
function gitInvocation(tokens) {
  let index = 0;
  let directory = null;
  const configs = [];
  const result = (subcommand, from, unknownOption = null) =>
    ({ subcommand, args: tokens.slice(from), directory, configs, unknownOption });
  while (index < tokens.length && isOption(tokens[index])) {
    const option = tokens[index];
    if (option in GIT_HELP_OPTS) {
      return result(GIT_HELP_OPTS[option], index + 1);
    }
    if (option === '-C') directory = tokens[index + 1] ?? null;
    if (option === '-c' || option === '--config-env') configs.push(tokens[index + 1] ?? '');
    if (option.startsWith('--config-env=')) configs.push(option.slice('--config-env='.length));
    if (GIT_OPTS_WITH_VALUE.has(option)) index += 2;
    else if (GIT_FLAG_OPTS.has(option) || GIT_ATTACHED_OPTS.some(prefix => option.startsWith(prefix))) index += 1;
    else return result('', index + 1, option);
  }
  return result(tokens[index] ?? '', index + 1);
}

/** Short-option clusters such as -fd contain a flag when any of their letters match. */
export const hasShortFlag = (args, letter) =>
  args.some(a => /^-[A-Za-z]+$/.test(a) && a.slice(1).includes(letter));

const DELETES_OR_OVERWRITES_ALL_ARGS = new Set([
  'rm', 'del', 'erase', 'rmdir', 'rd', 'unlink', 'truncate', 'touch', 'shred', 'tee',
  'mv', 'move', 'ren', 'rename-item', 'move-item', 'mi',
  'remove-item', 'ri', 'clear-content', 'clc', 'set-content', 'sc', 'add-content', 'ac',
  'out-file', 'new-item', 'ni', 'tee-object',
  // A link to a guarded file is a way to write it later, so ln's source counts too.
  'ln',
]);
const COPIES_TO_LAST_ARG = new Set(['cp', 'copy', 'copy-item', 'cpi', 'install', 'xcopy', 'robocopy']);
const EDITS_IN_PLACE = new Set(['sed', 'perl']);
const GIT_SUBCOMMANDS_THAT_WRITE_PATHS = new Set(['checkout', 'restore', 'rm', 'mv']);
const WRITING_PROGRAMS = new Set([...DELETES_OR_OVERWRITES_ALL_ARGS, ...COPIES_TO_LAST_ARG, ...EDITS_IN_PLACE, 'dd', 'git']);

/** The paths a command segment writes, overwrites or deletes, as written in the command. */
export function writeTargets(segment) {
  const targets = [];

  // The target read both ways, as with tokenisations.
  const redirects = [/\d*>>?(?!&)\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;|&<>"'])+)/g, /\d*>>?(?!&)\s*("[^"]*"|'[^']*'|[^\s;|&<>]+)/g];
  // Each target is also read as bash reads it (.git/con\fig).
  for (const match of redirects.flatMap(pattern => [...segment.matchAll(pattern)])) {
    for (const target of new Set([unquote(match[1]), bashWord(match[1])])) {
      if (!/^(\/dev\/null|\$null|nul)$/i.test(target)) targets.push(target);
    }
  }

  for (const match of segment.matchAll(/\[(?:system\.)?io\.file\]::\w+\s*\(\s*("[^"]*"|'[^']*'|[^,)\s]+)/gi)) {
    targets.push(unquote(match[1]));
  }

  for (const tokens of tokenisations(segment)) {
    targets.push(...tokenWriteTargets(tokens.map(unquote)), ...tokenWriteTargets(tokens.map(bashWord)));
  }
  return targets;
}

// The paths a simple command's words name as written, deleted or overwritten. Each command it
// runs is checked, whatever wraps it.
const tokenWriteTargets = (tokens, laterWords = false) => wrappedCommands(tokens, laterWords).flatMap(([words, start]) => programWriteTargets(words, start));

// Commands that run the command after their options, as the workstation guard lists them. `values`:
// options taking a separate value; `skip`: positional words before the command (timeout's duration).
const WRAPPERS = {
  command: { values: [] }, builtin: { values: [] }, exec: { values: ['-a'] }, nohup: { values: [] }, time: { values: [] },
  nice: { values: ['-n', '--adjustment'] }, timeout: { values: ['-s', '--signal', '-k', '--kill-after'], skip: 1 },
  stdbuf: { values: ['-i', '-o', '-e'] }, setsid: { values: [] }, env: { values: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'] },
  sudo: { values: ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T'] }, doas: { values: ['-u', '-C'] },
  xargs: { values: ['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs'] },
  flock: { values: ['-w', '--timeout', '-E', '--conflict-exit-code'], skip: 1 },
};

// Many programs run the command after their options (ionice, taskset, chroot, strace, find -exec,
// and an open list more), so behind any program that isn't a listed wrapper, a later word naming
// one of these counts as a command too: programs that write files, print the environment or start
// a nested Claude session, and the string runners (su -c, watch). The word is bare or a full
// path (/bin/rm, ~/.local/bin/claude, claude's versions/<n> binary); a relative path isn't read.
// Fails closed: `grep -rn rm .github`, `which claude` and `cd ~/src/claude` are read as commands,
// deliberately. A bare env counts only before an option or an assignment, since a folder called env
// (`rm -rf env`) is common. ps is left out: `docker ps --filter name=x` reads as ps e.
const LATER_COMMANDS = new Set(['rm', 'rmdir', 'unlink', 'truncate', 'touch', 'shred', 'tee', 'mv', 'ln', 'cp', 'install',
  'dd', 'sed', 'perl', 'git', 'printenv', 'env', 'claude', 'su', 'runuser', 'script', 'flock', 'watch']);
const FULL_PATH = /^(?:\/|~\/|\$HOME\/|\$\{HOME\}\/)\S*$/;
const CLAUDE_VERSIONS = /(^|\/)claude\/versions\/[^/]+$/;
// The program a later word names, or null.
function laterCommand(tokens, i) {
  const word = tokens[i];
  const fullPath = FULL_PATH.test(word);
  if (fullPath && CLAUDE_VERSIONS.test(word)) return 'claude';
  if (/[\s/\\]/.test(word) && !fullPath) return null;
  const name = programName(word);
  if (!LATER_COMMANDS.has(name)) return null;
  return name !== 'env' || /^-|^[A-Za-z_]\w*=/.test(tokens[i + 1] ?? '') ? name : null;
}

// One run per program name, so a long run of rm words stays linear: the first, whose arguments
// include every later word. env's first and last are both followed as wrappers (the first is the
// one that runs if the program before it runs its arguments; the last is the one most likely to
// have nothing left to run), without this later-word scan again, which already covers their
// words; every -S string after an env is read on its own as well.
// The words after the program are read whole and, when find's -exec ends there (; or {} +), once
// per section too, so a run ends where find's command does (find -exec cp x y ';' copies to y, not
// to ;) and a harmless first -exec can't stand in for a later one. Reading the whole as well keeps
// a ; that is only an argument (cp a ';' b) from hiding the rest. Each word is in one section.
function laterCommands(tokens, start, budget) {
  const words = tokens.slice(start + 1);
  const found = sectionCommands(words, budget);
  if (!words.some((w, i) => w === ';' || (w === '+' && words[i - 1] === '{}'))) return found;
  let from = 0;
  for (let i = 0; i <= words.length; i++) {
    if (i < words.length && words[i] !== ';' && !(words[i] === '+' && words[i - 1] === '{}')) continue;
    found.push(...sectionCommands(words.slice(from, i), budget));
    from = i + 1;
  }
  return found;
}

function sectionCommands(words, budget) {
  const runs = new Map();
  let firstEnv = null;
  const splits = [];
  for (let i = 0; i < words.length; i++) {
    if (firstEnv !== null) {
      const split = envSplitString(words[i], words[i + 1]);
      if (split !== null) {
        spendSplit(budget);
        splits.push(...wrappedCommands(envSplitWords(split), true, 0, budget));
      }
    }
    const name = laterCommand(words, i);
    if (!name) continue;
    if (name === 'env' && firstEnv === null) firstEnv = i;
    if (!runs.has(name) || name === 'env') runs.set(name, [words, i]);
  }
  const envRuns = firstEnv === null ? [] : [...new Set([firstEnv, runs.get('env')[1]])].flatMap(i => wrappedCommands(words, false, i, budget));
  return [...[...runs].filter(([name]) => name !== 'env').map(([, run]) => run), ...envRuns, ...splits];
}

/**
 * The command a simple command runs, and the one each wrapper in front of it runs in turn, as
 * [words, start]: the command is words from start on. Positions, not copies, keep a long run of
 * wrappers linear. Every pass uses up at least one word, or swaps in env -S's words in front of the
 * rest (as env runs them), which come from a shorter string, so the loop ends; one budget of env -S
 * splits for the whole reading, nested readings included, bounds its cost. With
 * laterWords, a later word naming a program in
 * LATER_COMMANDS behind a program that isn't a listed wrapper: only for the parser's reading, since
 * the text readings also see prose (a here-document's body) as words.
 */
export function wrappedCommands(tokens, laterWords = false, from = 0, budget = { splits: MAX_ENV_SPLICES }) {
  const found = [];
  let start = from;
  for (;;) {
    while (start < tokens.length && isEnvAssignment(tokens[start])) start++;
    if (start >= tokens.length) break;
    found.push([tokens, start]);
    const name = programName(tokens[start]);
    const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (!wrapper) {
      if (laterWords) found.push(...laterCommands(tokens, start, budget));
      break;
    }
    if (name === 'env') {
      const [words, next] = envCommand(tokens, start + 1, budget);
      tokens = words;
      start = next;
      continue;
    }
    let i = start + 1;
    while (i < tokens.length && tokens[i].startsWith('-')) {
      if (tokens[i] === '--') { i++; break; }
      i += wrapper.values.includes(tokens[i]) ? 2 : 1;
    }
    start = i + (wrapper.skip ?? 0);
  }
  return found;
}

// env's options as GNU getopt reads them, and the command env runs, as [words, start]. In a cluster
// -u and -C take the rest as their value (-uS unsets S); only S splits a string. A long option may
// be any unique prefix (--un, --s=), and an = always attaches its value, even an empty one. -S's
// words go in front of the words after it, and option reading carries on through them, as env does
// (env -S 'rm -f' x runs rm -f x; env -S '-i claude'). Only a split copies the words, so a long run
// of plain env options stays positional.
// Each split copies the words after it, so many of them in one reading (env -S env -S env ..., or
// env -S '-S-i -S-i ...') would be quadratic; real commands use one or two, and past the cap the
// guard fails closed.
const MAX_ENV_SPLICES = 32;
function spendSplit(budget) {
  if (--budget.splits < 0) throw new Error(`the command chains more than ${MAX_ENV_SPLICES} env -S strings`);
}
const ENV_LONG = ['ignore-environment', 'null', 'unset', 'chdir', 'split-string', 'debug', 'block-signal',
  'default-signal', 'ignore-signal', 'list-signal-handling', 'help', 'version'];
const ENV_LONG_VALUES = new Set(['unset', 'chdir', 'split-string']);
function envCommand(tokens, from, budget) {
  let head = [], h = 0, j = from;
  const peek = () => (h < head.length ? head[h] : tokens[j]);
  const take = () => (h < head.length ? head[h++] : tokens[j++]);
  for (let word = peek(); word !== undefined && word.startsWith('-') && word !== '-'; word = peek()) {
    take();
    if (word === '--') break;
    let split = null;
    if (word.startsWith('--')) {
      const name = word.slice(2).split('=')[0];
      const value = word.includes('=') ? word.slice(word.indexOf('=') + 1) : undefined;
      const matches = ENV_LONG.filter(o => o.startsWith(name));
      const option = matches.includes(name) ? name : matches.length === 1 ? matches[0] : null;
      const given = option && ENV_LONG_VALUES.has(option) && value === undefined ? take() ?? '' : value;
      if (option === 'split-string') split = given;
    } else {
      const k = word.slice(1).search(/[uCS]/) + 1;
      if (k > 0) {
        const value = k + 1 < word.length ? word.slice(k + 1) : take() ?? '';
        if (word[k] === 'S') split = value;
      }
    }
    if (split !== null) {
      spendSplit(budget);
      head = [...envSplitWords(split), ...head.slice(h)];
      h = 0;
    }
  }
  if (peek() === '-') take();
  return h < head.length ? [[...head.slice(h), ...tokens.slice(j)], 0] : [tokens, j];
}

// env -S's string split into words as env splits it (coreutils manual, "-S/--split-string
// syntax"): spaces, tabs and \_ separate words outside quotes; single quotes keep everything but
// \' and \; elsewhere \f \n \r \t \v \# \$ \_ \" \' \\ are decoded; \c outside quotes, or # at
// the start of a word, ends the string. env rejects any other escape, so reading it as its letter
// only over-reads. ${NAME} stays as written: env expands it when it runs.
const ENV_ESCAPES = { f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '#': '#', $: '$', '"': '"', "'": "'", '\\': '\\' };
function envSplitWords(string) {
  const words = [];
  let word = null, quote = null;
  const add = text => { word = (word ?? '') + text; };
  const end = () => { if (word !== null) words.push(word); word = null; };
  for (let i = 0; i < string.length; i++) {
    const ch = string[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else if (ch === '\\' && (string[i + 1] === "'" || string[i + 1] === '\\')) add(string[++i]);
      else add(ch);
    } else if (ch === '\\') {
      const escape = string[++i] ?? '';
      if (escape === 'c' && !quote) break;
      if (escape === '_' && !quote) end();
      else add(escape === '_' ? ' ' : ENV_ESCAPES[escape] ?? escape);
    } else if (quote === '"' && ch === '"') quote = null;
    else if (!quote && (ch === '"' || ch === "'")) { quote = ch; add(''); }
    else if (!quote && /[ \t\n\r\v\f]/.test(ch)) end();
    else if (!quote && ch === '#' && word === null) break;
    else add(ch);
  }
  end();
  return words;
}

// A loose reading of an env -S string, for words behind a program that isn't a listed wrapper,
// where it can only add readings: -S or a cluster with S in it (-iS), and any prefix of
// --split-string, attached or the next word.
function envSplitString(option, next) {
  const short = option.match(/^-[a-zA-Z0-9]*S(.*)$/s);
  const long = option.match(/^--([a-z-]+)(?:=(.*))?$/s);
  const attached = short ? short[1] : long && 'split-string'.startsWith(long[1]) ? long[2] ?? '' : null;
  if (attached === null) return null;
  return attached || next || '';
}

// A command's operands, read two ways, since the hook can't see whether POSIXLY_CORRECT is set (from
// env, export or the session). getopt: every word not starting with -, and every word after the
// first -- (rm -- -x/../.git/config removes -x/../.git/config). POSIXLY_CORRECT: every word from
// the first operand on (rm x -d/../.git/config). A lone - is an operand in both.
const isOperand = word => word === '-' || !isOption(word);
function operandReadings(args) {
  const dashes = args.indexOf('--');
  const getopt = dashes < 0 ? args.filter(isOperand) : [...args.slice(0, dashes).filter(isOperand), ...args.slice(dashes + 1)];
  const first = args.findIndex(isOperand);
  return { getopt, posix: first < 0 ? [] : args.slice(first) };
}
const operands = args => {
  const { getopt, posix } = operandReadings(args);
  return [...new Set([...getopt, ...posix])];
};

// The paths one command's words (from start on) name as written, deleted or overwritten, by program.
// cp, install, mv and ln write into a folder named by -t or --target-directory (any unique prefix,
// the value attached or the next word, or the rest of a cluster as in -vtDIR), or into the last
// argument when it is a folder, each source under its own name: cp /tmp/x/.editorconfig . writes
// ./.editorconfig. The hook can't tell whether the last argument is a folder, so it is read both
// ways; a guarded file copied anywhere (cp global.json /tmp/x) reads as a write of its name too.
// Other options take a value even when it starts with - (cp -S -t -t dir x sets the suffix to -t),
// so no word is skipped as a value: every word after a -t spelling is a folder too, and so is the
// last argument whatever -t spellings there are (cp -S -t foo /tmp/config .git writes .git/config).
// Each source goes into every folder, since some guards need the folder and the name together
// (.git/config); a decoy can put the real folder anywhere. getopt permutes, so the last operand
// may sit before trailing options (cp x .git -S y copies into .git); it is then a plain word
// directly before an option, so each such word is a folder too. After --, every word is an
// operand, even one starting with - (cp x -- -d/../.git), and with POSIXLY_CORRECT set (from env,
// export or the session, so not something to look for) so is every word from the first operand on
// (cp x -d/../.git): both readings count. More than MAX_TARGET_FOLDERS folders the
// command could write into fail closed (a real one names one or two), which keeps it linear.
const INTO_FOLDER = new Set(['cp', 'install', 'mv', 'ln']);
const MAX_TARGET_FOLDERS = 8;
function folderWrites(args) {
  const folders = [];
  const sources = [];
  let afterDashes = false;
  let previousPlain = null;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    if (!afterDashes && word === '--') { afterDashes = true; continue; }
    if (afterDashes || isOperand(word)) {
      sources.push(word);
      previousPlain = word;
      continue;
    }
    if (previousPlain !== null) folders.push(previousPlain);
    previousPlain = null;
    const long = word.match(/^--(t[a-z-]*)(?:=([\s\S]*))?$/);
    const short = word.match(/^-[a-zA-Z]*?t([\s\S]*)$/);
    const folder = long && 'target-directory'.startsWith(long[1]) ? long[2] ?? args[i + 1] : short ? short[1] || args[i + 1] : undefined;
    if (folder !== undefined) folders.push(folder);
  }
  const posixOperands = operandReadings(args).posix;
  if (sources.length > 1) folders.push(sources.at(-1));
  if (posixOperands.length > 1) folders.push(posixOperands.at(-1));
  sources.push(...posixOperands.filter(word => isOption(word)));
  const distinct = [...new Set(folders)];
  if (distinct.length > MAX_TARGET_FOLDERS) throw new Error(`the command names more than ${MAX_TARGET_FOLDERS} folders it could copy into`);
  const name = source => source.replace(/[/\\]+$/, '').split(/[/\\]/).pop();
  const names = [...new Set(sources.map(name))];
  // One cp past the per-call cap fails here, before its pairs are built (eight folders of short
  // names would otherwise overflow the stack when the targets are spread into a list).
  if (distinct.length * names.length > MAX_WRITE_TARGETS) throw new Error(`the command writes more than ${MAX_WRITE_TARGETS} paths to check`);
  return [...distinct, ...distinct.flatMap(folder => names.map(n => `${folder.replace(/[/\\]+$/, '')}/${n}`))];
}

function programWriteTargets(words, start) {
  const targets = [];
  const program = programName(words[start]);
  if (!WRITING_PROGRAMS.has(program)) return targets;
  const args = words.slice(start + 1);
  const plainArgs = operands(args);

  if (DELETES_OR_OVERWRITES_ALL_ARGS.has(program)) targets.push(...plainArgs);
  if (COPIES_TO_LAST_ARG.has(program)) {
    const destination = args.findIndex(a => /^-destination$/i.test(a));
    if (destination >= 0 && args[destination + 1]) targets.push(args[destination + 1]);
    else for (const reading of Object.values(operandReadings(args))) if (reading.length > 1) targets.push(reading.at(-1));
  }
  if (INTO_FOLDER.has(program)) targets.push(...folderWrites(args));
  if (EDITS_IN_PLACE.has(program) && args.some(a => /^(-[A-Za-z]*i|--in-place)/.test(a))) targets.push(...plainArgs);
  if (program === 'dd') targets.push(...args.filter(a => a.startsWith('of=')).map(a => a.slice(3)));
  if (program === 'git') {
    const git = gitInvocation(args);
    // git also ends options at --end-of-options.
    const gitArgs = git.args.map(a => (a === '--end-of-options' ? '--' : a));
    if (GIT_SUBCOMMANDS_THAT_WRITE_PATHS.has(git.subcommand)) targets.push(...operands(gitArgs));
  }

  return targets;
}

// Redirections that write to a file (>&2 copies a descriptor and >&- closes one).
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '>&', '<>']);
const isNullDevice = target => /^(\/dev\/null|\$null|nul)$/i.test(target);

/**
 * The bash parser's reading of the write targets: every simple command at any depth, its writing
 * redirections (>| and >&file included) and its words by program, following bash -c lines.
 * Nothing for a command the parser can't read (the guard denies such bash).
 */
function parsedWriteTargets(command, depth = 0, seen = new Set()) {
  if (depth > MAX_DEPTH) throw new Error(`the command nests commands more than ${MAX_DEPTH} deep`);
  return (parse(command).commands ?? []).flatMap(c => {
    const words = c.words.map(w => w.value);
    const redirected = c.redirects
      .filter(r => WRITE_REDIRECTS.has(r.op) && !(r.op === '>&' && /^(\d+|-)$/.test(r.target.value)))
      .map(r => r.target.value);
    return [...redirected, ...tokenWriteTargets(words, true),
      ...unreadLines(words, seen).flatMap(({ line }) => parsedWriteTargets(line, depth + 1, seen))];
  }).filter(target => !isNullDevice(target));
}

// Every rule looks each target up on disk, so past MAX_WRITE_TARGETS distinct targets (more than a
// 32 KB rm of the shortest distinct names gives) the command fails closed rather than run long: copies
// into several folders multiply (each name in each folder), and several such cp commands add up.
const MAX_WRITE_TARGETS = 16384;

/** Write targets across every segment of a command, read by the text rules and by the bash parser, each once. */
export function commandWriteTargets(command) {
  const targets = [...new Set([...splitSegments(command).flatMap(writeTargets), ...parsedWriteTargets(command)])];
  if (targets.length > MAX_WRITE_TARGETS) throw new Error(`the command writes more than ${MAX_WRITE_TARGETS} paths to check`);
  return targets;
}
