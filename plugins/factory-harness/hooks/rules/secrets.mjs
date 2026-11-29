// Keeps secrets out of the agent's context: no reading, writing or searching secret
// files, and no commands that print credentials or the environment. Applies to every tool, reads
// included. On a runner the environment holds the Claude token, and the event payload file holds
// every comment on the issue, so both count as secrets.

import { baseName, expandHome, isUnder, normalisePath, pathForms, segments } from '../lib/paths.mjs';
import {
  gitInvocations, invocationsOf, parsedCommandWords, parsedTexts, programName, splitSegments, tokenisations, unquote, wrappedCommands,
} from '../lib/command.mjs';
import { nextStepAfterBlock } from '../lib/next-step.mjs';

const SECRET_FILE_NAMES = new Set(['.git-credentials', '.netrc', '_netrc']);
const ENV_FILE_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
const SECRET_EXTENSIONS = /\.(pfx|p12|pem|key)$/;
const SSH_KEY_NAMES = /^id_(rsa|dsa|ecdsa|ed25519)/;
const HOME_SECRET_FOLDERS = ['.ssh', '.aws', '.azure', '.config/gh'];
// A process's environment, its open files, and the runner's event payload folder.
const SYSTEM_SECRET_FOLDERS = ['/proc', '/dev/fd'];
const SECRET_VARIABLES = /CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|OTEL_EXPORTER_OTLP_(\w+_)?HEADERS|AGENT_OTEL_HEADERS|GITHUB_EVENT_PATH|ACTIONS_ID_TOKEN_REQUEST_TOKEN|ACTIONS_RUNTIME_TOKEN/i;
// Shell built-ins that print every variable when given no names, with the option letters that
// still list them (declare -p -x, declare -px).
const LISTS_VARIABLES = { export: 'p', set: '', declare: 'px', typeset: 'px' };
// env's options that take the next word as their value; -S runs a command, so env then prints nothing.
const ENV_OPTS_WITH_VALUE = new Set(['-u', '--unset', '-C', '--chdir']);
const ENVIRONMENT_PRINTERS = new Set(['printenv', 'env', 'ps', ...Object.keys(LISTS_VARIABLES)]);

export function isSecretPath(normalisedPath, home) {
  const name = baseName(normalisedPath);
  if (SECRET_FILE_NAMES.has(name) || SECRET_EXTENSIONS.test(name) || SSH_KEY_NAMES.test(name)) return true;
  if ((name === '.env' || name.startsWith('.env.')) && !ENV_FILE_TEMPLATES.has(name)) return true;
  if (name === 'environ' || SYSTEM_SECRET_FOLDERS.some(folder => isUnder(normalisedPath, folder))) return true;

  const parts = segments(normalisedPath);
  if (parts.includes('_github_workflow')) return true;
  if (parts.some((part, i) => part === 'microsoft' && parts[i + 1] === 'usersecrets')) return true;

  const realHome = normalisePath(home).replace(/\/$/, '');
  return HOME_SECRET_FOLDERS.some(folder => isUnder(normalisedPath, `${realHome}/${folder}`));
}

function commandPrintsCredentials(command) {
  if (invocationsOf(command, 'gh').some(args => args[0] === 'auth' && args[1] === 'token')) return '`gh auth token`';
  if (invocationsOf(command, 'dotnet').some(args => args[0] === 'user-secrets')) return '`dotnet user-secrets`';
  if (gitInvocations(command).some(git => git.args.includes('--no-index'))) {
    return 'a `git --no-index` read, which reaches files outside the repo,';
  }
  if ([command, ...parsedTexts(command)].some(text => SECRET_VARIABLES.test(text))) return 'a variable that';
  return printsEnvironment(command) ? 'printing the environment' : null;
}

// env with nothing left to run after its options and assignments.
function envPrints(args) {
  let i = 0;
  for (; i < args.length && args[i].startsWith('-'); i++) {
    if (args[i] === '--') { i++; break; }
    if (/^(-S|--split-string)/.test(args[i])) return false;
    if (ENV_OPTS_WITH_VALUE.has(args[i])) i++;
  }
  while (i < args.length && /^[A-Za-z_]\w*=/.test(args[i])) i++;
  return i >= args.length;
}

// ps's BSD-style e option (ps e, ps eww, ps eo pid,args) prints each process's environment. The
// values of ps's value options (-U runner, ps U runner, -C dotnet) are names, not options, so they're skipped.
const PS_OPTS_WITH_VALUE = new Set(['-u', '-U', '-g', '-G', '-p', '-C', '-o', '-O', '-t', '-q', '-s', '-k',
  '--pid', '--ppid', '--user', '--User', '--group', '--Group', '--format', '--sort', '--tty', '--sid', '--quick-pid']);
function psPrintsEnvironment(args) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('-')) {
      // A value letter takes the rest of its cluster (-oargs), or the next word when it ends the cluster (-fu runner).
      if (PS_OPTS_WITH_VALUE.has(arg) || /^-[^uUgGpCoOtqsk]*[uUgGpCoOtqsk]$/.test(arg)) i++;
      continue;
    }
    // A BSD cluster: an e before any value letter means the environment (any other letter there is
    // either a flag or a ps error). A value letter takes the rest of the word, or the next word when it ends it.
    if (/^[^oOpqtUk]*e/.test(arg)) return true;
    if (/^[^oOpqtUk]*[oOpqtUk]$/.test(arg)) i++;
  }
  return false;
}

function printsVariables(program, args) {
  if (program === 'printenv') return true;
  // The older test (only options and assignments) is kept as well: it also counts env -S, whose
  // string can be assignments alone.
  if (program === 'env') return envPrints(args) || args.every(arg => arg.startsWith('-') || /^[A-Za-z_]\w*=/.test(arg));
  if (program === 'ps') return psPrintsEnvironment(args);
  const letters = LISTS_VARIABLES[program];
  return args.every(arg => new RegExp(`^-[${letters}]+$`).test(arg)) && (letters !== '' || args.length === 0);
}

/**
 * True for printenv, env with no command to run, a shell built-in listing every variable, ps with
 * its environment option, whoever runs them (a full path, sudo, nohup, command), or env: or
 * [Environment]::GetEnvironmentVariables in PowerShell.
 */
function printsEnvironment(command) {
  if (/\b(gci|get-childitem|ls|dir|gi|get-item)\b[^|;]*\benv:/i.test(command)) return true;
  if (/\[(system\.)?environment\]::getenvironmentvariables/i.test(command)) return true;
  const prints = ([all, start]) => {
    const program = programName(all[start]);
    return ENVIRONMENT_PRINTERS.has(program) && printsVariables(program, all.slice(start + 1));
  };
  return splitSegments(command).flatMap(tokenisations).some(tokens => wrappedCommands(tokens.map(unquote)).some(prints)) ||
    parsedCommandWords(command).some(words => wrappedCommands(words, true).some(prints));
}

// A token's path readings: as written, after a name and = (an assignment, --env-file=.env, after
// the first = and after the last), and after an @ (curl -d @.env, curl -d@.env, gh api -F body=@.env).
function pathCandidates(token) {
  const afterEquals = [token, token.slice(token.indexOf('=') + 1), token.slice(token.lastIndexOf('=') + 1)];
  return afterEquals.flatMap(t => [t, t.slice(t.indexOf('@') + 1)]).filter(Boolean);
}

// Every token in the command that could be a path, as written and in bash's reading, checked
// against the secret paths. Text containing spaces, such as a commit message, is prose rather than a path.
function secretPathInCommand(command, context, cwd) {
  const { home } = context;
  const tokens = [...splitSegments(command).flatMap(segment => tokenisations(segment).flat().map(unquote)), ...parsedTexts(command)];
  const candidates = new Set(tokens.filter(t => !/\s/.test(t)).flatMap(pathCandidates));
  for (const candidate of candidates) {
    if (pathForms(candidate, context, cwd).some(p => isSecretPath(p, home))) return candidate;
  }
  return null;
}

export function check(change, context) {
  const nextStep = nextStepAfterBlock(context.env);
  const blocked = what =>
    `Blocked: ${what} may hold secrets, and secrets must never reach the model or a public repo. ` +
    `If the task needs a secret value, it belongs in configuration the user provides. ${nextStep}`;

  const path = change.paths.find(p => isSecretPath(p, context.home));
  if (path) return blocked(path);

  if (change.command) {
    const credentialCommand = commandPrintsCredentials(change.command);
    if (credentialCommand) return blocked(credentialCommand);

    const mentioned = secretPathInCommand(change.command, context, change.cwd);
    if (mentioned) return blocked(mentioned);
  }

  return null;
}
