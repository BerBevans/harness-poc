// What a bash command runs and writes, from the parser in shell-parse.mjs. The guard denies bash the
// parser can't read, and PowerShell and cmd altogether, so there is no other reading.

import { parseShell } from './shell-parse.mjs';

// bash's $'...' escapes: \n and the like, \xHH, \uHHHH, \UHHHHHHHH and octal \NNN.
const ANSI_ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
export const ansiC = body => body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{1,4}|U[0-9a-fA-F]{1,8}|[0-7]{1,3}|[\s\S])/g,
  (_, e) => /^[xuU]./.test(e) ? String.fromCodePoint(parseInt(e.slice(1), 16))
    : /^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8)) : ANSI_ESCAPES[e] ?? e);

const isOption = token => /^-/.test(token);

// "/usr/bin/git" -> "git"
export const programName = word => word.split('/').pop().toLowerCase();

/** Every invocation of a program in the command, as its argument lists. */
export const invocationsOf = (command, program) => parsedCommandWords(command)
  .map(words => [words, words.findIndex(w => programName(w) === program)])
  .filter(([, index]) => index >= 0)
  .map(([words, index]) => words.slice(index + 1));

/**
 * Bash's own reading of the command: every simple command, as the words bash passes (quotes removed,
 * $'...' decoded). Nothing for a line the parser can't read (parseError says why, and the guard
 * denies such bash).
 */
export const parsedCommandWords = command => parsedCommands(command).map(c => c.words);

/**
 * The same reading with each simple command's assignments (`NAME=value`) and redirection targets
 * as well as its words. Here-document delimiters aren't targets; their bodies are data.
 */
export const parsedCommands = command => (parse(command).commands ?? []).map(c => ({
  words: c.words.map(w => w.value),
  assignments: c.assignments.map(a => `${a.name}=${a.value.value}`),
  redirectTargets: c.redirects.filter(r => !r.heredoc).map(r => r.target.value),
}));

/**
 * Every word, assignment and redirection target in bash's reading, for the rules that scan text, with
 * the words outside any simple command (for and case lists, [[ ]], array values): data, but text a
 * command can act on.
 */
export const parsedTexts = command =>
  [...parsedCommands(command).flatMap(c => [...c.words, ...c.assignments, ...c.redirectTargets]), ...(parse(command).data ?? []).map(w => w.value)];

/** The constructs that leave something running after bash returns or alongside the command (&, coproc, <(...), >(...)). */
export const asynchronousParts = command => parse(command).asynchronous ?? [];

/** Why the bash parser can't read the command, or null when it can. */
export const parseError = command => parse(command).error ?? null;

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
 * subcommand is then ''.
 */
export const gitInvocations = command => invocationsOf(command, 'git').map(gitInvocation);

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

// A link to a guarded file is a way to write it later, so ln's source counts too.
const DELETES_OR_OVERWRITES_ALL_ARGS = new Set(['rm', 'rmdir', 'unlink', 'truncate', 'touch', 'shred', 'tee', 'mv', 'ln']);
const COPIES_TO_LAST_ARG = new Set(['cp', 'install']);
const EDITS_IN_PLACE = new Set(['sed', 'perl']);
const GIT_SUBCOMMANDS_THAT_WRITE_PATHS = new Set(['checkout', 'restore', 'rm', 'mv']);
const WRITING_PROGRAMS = new Set([...DELETES_OR_OVERWRITES_ALL_ARGS, ...COPIES_TO_LAST_ARG, ...EDITS_IN_PLACE, 'dd', 'git']);

// The paths a simple command's words name as written, deleted or overwritten. Each command it
// runs is checked, whatever wraps it.
const wordWriteTargets = words => wrappedCommands(words).flatMap(([words, start]) => programWriteTargets(words, start));

// The wrappers Claude Code skips when it matches an allow rule (code.claude.com/docs/en/permissions), so
// an allowed `rm` stays allowed behind one. `values`: options taking a separate value; `skip`:
// positional words before the command (timeout's duration). No role may run any other wrapper, or a
// shell, on a command line; the git-output-denied job in run-agent-check.yml proves it with the hooks out.
const WRAPPERS = {
  command: { values: [] }, builtin: { values: [] }, nohup: { values: [] }, time: { values: [] },
  nice: { values: ['-n', '--adjustment'] }, timeout: { values: ['-s', '--signal', '-k', '--kill-after'], skip: 1 },
  stdbuf: { values: ['-i', '-o', '-e'] },
  xargs: { values: ['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s', '--arg-file', '--delimiter', '--max-args', '--max-procs'] },
};

/**
 * The command a simple command runs, and the one each wrapper in front of it runs in turn, as
 * [words, start]: the command is words from start on. Positions, not copies, keep a long run of
 * wrappers linear.
 */
export function wrappedCommands(words) {
  const found = [];
  for (let start = 0; start < words.length;) {
    found.push([words, start]);
    const name = programName(words[start]);
    if (!Object.hasOwn(WRAPPERS, name)) break;
    const wrapper = WRAPPERS[name];
    let i = start + 1;
    while (i < words.length && words[i].startsWith('-')) {
      if (words[i] === '--') { i++; break; }
      i += wrapper.values.includes(words[i]) ? 2 : 1;
    }
    start = i + (wrapper.skip ?? 0);
  }
  return found;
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
  const name = source => source.replace(/\/+$/, '').split('/').pop();
  const names = [...new Set(sources.map(name))];
  // One cp past the per-call cap fails here, before its pairs are built (eight folders of short
  // names would otherwise overflow the stack when the targets are spread into a list).
  if (distinct.length * names.length > MAX_WRITE_TARGETS) throw new Error(`the command writes more than ${MAX_WRITE_TARGETS} paths to check`);
  return [...distinct, ...distinct.flatMap(folder => names.map(n => `${folder.replace(/\/+$/, '')}/${n}`))];
}

const isInPlaceOption = word => /^(-[A-Za-z]*i|--in-place)/.test(word);

function programWriteTargets(words, start) {
  const targets = [];
  const program = programName(words[start]);
  if (!WRITING_PROGRAMS.has(program)) return targets;
  const args = words.slice(start + 1);
  const plainArgs = operands(args);

  if (DELETES_OR_OVERWRITES_ALL_ARGS.has(program)) targets.push(...plainArgs);
  if (COPIES_TO_LAST_ARG.has(program)) {
    for (const reading of Object.values(operandReadings(args))) if (reading.length > 1) targets.push(reading.at(-1));
  }
  if (INTO_FOLDER.has(program)) targets.push(...folderWrites(args));
  if (EDITS_IN_PLACE.has(program) && args.some(isInPlaceOption)) targets.push(...plainArgs);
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
const isNullDevice = target => target === '/dev/null';

/** A word, and each part of a brace list or ${name:-default} in it: {a,src/.env} names src/.env. */
export function braceParts(word) {
  if (!word.includes('{')) return [word];
  const parts = word.split(/[{},]/).filter(Boolean);
  return [word, ...parts, ...parts.map(part => part.replace(/^\w+:?[-=+]/, '')).filter(Boolean)];
}

// What a writing command's substitutions print isn't known, so every word inside one counts as a
// path it could write: rm $(git ls-files .github).
const SUBSTITUTION = /[$<>]\(|`/;
// Naming a writing command is enough, since a substitution can hide the only target: rm -f$(echo ' ' x).
const namesWriter = words =>
  words.some(w => [DELETES_OR_OVERWRITES_ALL_ARGS, COPIES_TO_LAST_ARG, GIT_SUBCOMMANDS_THAT_WRITE_PATHS].some(set => set.has(programName(w)))) ||
  (words.some(w => EDITS_IN_PLACE.has(programName(w))) && words.some(isInPlaceOption));
const substitutedTexts = words => words.filter(w => w.dynamic && SUBSTITUTION.test(w.raw)).flatMap(w => parsedTexts(w.raw));

/**
 * The bash parser's reading of the write targets: every simple command's writing redirections (>| and
 * >&file included), its words by program and the words inside their substitutions.
 * Nothing for a command the parser can't read (the guard denies such bash).
 */
function parsedWriteTargets(command) {
  return (parse(command).commands ?? []).flatMap(c => {
    const words = c.words.map(w => w.value);
    const redirects = c.redirects
      .filter(r => WRITE_REDIRECTS.has(r.op) && !(r.op === '>&' && /^(\d+|-)$/.test(r.target.value)))
      .map(r => r.target);
    const written = wordWriteTargets(words);
    return [...redirects.map(t => t.value), ...written,
      ...substitutedTexts([...redirects, ...(written.length > 0 || namesWriter(words) ? c.words : [])])];
  }).filter(target => !isNullDevice(target));
}

// Every rule looks each target up on disk, so past MAX_WRITE_TARGETS distinct targets (more than a
// 32 KB rm of the shortest distinct names gives) the command fails closed rather than run long: copies
// into several folders multiply (each name in each folder), and several such cp commands add up.
const MAX_WRITE_TARGETS = 16384;

/** The paths a command writes, overwrites or deletes, each once. */
export function commandWriteTargets(command) {
  const targets = [...new Set(parsedWriteTargets(command).flatMap(braceParts))];
  if (targets.length > MAX_WRITE_TARGETS) throw new Error(`the command writes more than ${MAX_WRITE_TARGETS} paths to check`);
  return targets;
}
