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

// The programs a role may run that change the files they name. No allow list names cp, mv, tee, sed and
// the rest, or lets a command hold a substitution, a brace list or a variable in a path.
const GIT_SUBCOMMANDS_THAT_WRITE_PATHS = new Set(['checkout', 'rm']);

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

// Every word counts as a path, options too: `rm -f` names no guarded file, and after -- a word starting
// with - is one (rm -- -x/../global.json).
function programWriteTargets(words, start) {
  const program = programName(words[start]);
  const args = words.slice(start + 1);
  if (program === 'rm') return args;
  if (program !== 'git') return [];
  const git = gitInvocation(args);
  return GIT_SUBCOMMANDS_THAT_WRITE_PATHS.has(git.subcommand) ? git.args : [];
}

// Redirections that write to a file (>&2 copies a descriptor and >&- closes one).
const WRITE_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>', '>&', '<>']);
const isNullDevice = target => target === '/dev/null';

/**
 * The paths a command writes, overwrites or deletes, each once: every simple command's writing
 * redirections (>| and >&file included) and what rm, git rm and git checkout name. Nothing for a
 * command the parser can't read (the guard denies such bash).
 */
export function commandWriteTargets(command) {
  const targets = (parse(command).commands ?? []).flatMap(c => [
    ...c.redirects
      .filter(r => WRITE_REDIRECTS.has(r.op) && !(r.op === '>&' && /^(\d+|-)$/.test(r.target.value)))
      .map(r => r.target.value),
    ...wrappedCommands(c.words.map(w => w.value)).flatMap(([words, start]) => programWriteTargets(words, start)),
  ]);
  return [...new Set(targets)].filter(target => !isNullDevice(target));
}
