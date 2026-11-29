// Keeps secrets out of the agent's context: no reading, writing or searching secret
// files, and no commands that print credentials or the environment. Applies to every tool, reads
// included. On a runner the environment holds the Claude token, and the event payload file holds
// every comment on the issue, so both count as secrets.

import { baseName, expandHome, isUnder, normalisePath, pathForms, segments } from '../lib/paths.mjs';
import { gitInvocations, invocationsOf, parsedCommandWords, parsedTexts, splitSegments, tokenisations, unquote } from '../lib/command.mjs';
import { nextStepAfterBlock } from '../lib/next-step.mjs';

const SECRET_FILE_NAMES = new Set(['.git-credentials', '.netrc', '_netrc']);
const ENV_FILE_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template']);
const SECRET_EXTENSIONS = /\.(pfx|p12|pem|key)$/;
const SSH_KEY_NAMES = /^id_(rsa|dsa|ecdsa|ed25519)/;
const HOME_SECRET_FOLDERS = ['.ssh', '.aws', '.azure', '.config/gh'];
// A process's environment, its open files, and the runner's event payload folder.
const SYSTEM_SECRET_FOLDERS = ['/proc', '/dev/fd'];
const SECRET_VARIABLES = /CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY|OTEL_EXPORTER_OTLP_(\w+_)?HEADERS|AGENT_OTEL_HEADERS|GITHUB_EVENT_PATH|ACTIONS_ID_TOKEN_REQUEST_TOKEN|ACTIONS_RUNTIME_TOKEN/i;
// Shell built-ins that print every variable when given no names.
const LISTS_VARIABLES = { export: ['-p'], set: [], declare: ['-p', '-x', '-px', '-xp'], typeset: ['-p', '-x'] };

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

/** True for printenv, env with no command to run, a shell built-in listing every variable, or env: in PowerShell. */
function printsEnvironment(command) {
  if (/\b(gci|get-childitem|ls|dir|gi|get-item)\b[^|;]*\benv:/i.test(command)) return true;
  const words = [...splitSegments(command).flatMap(tokenisations).map(tokens => tokens.map(unquote)), ...parsedCommandWords(command)];
  return words.some(([program, ...args]) => {
    if (program === 'printenv') return true;
    if (program === 'env') return args.every(arg => arg.startsWith('-') || /^[A-Za-z_]\w*=/.test(arg));
    const listing = Object.hasOwn(LISTS_VARIABLES, program) ? LISTS_VARIABLES[program] : undefined;
    return listing !== undefined && (args.length === 0 || (args.length === 1 && listing.includes(args[0])));
  });
}

// Every token in the command that could be a path, as written and in bash's reading, checked
// against the secret paths. Text containing spaces, such as a commit message, is prose rather than a path.
function secretPathInCommand(command, context, cwd) {
  const { home } = context;
  const tokens = [...splitSegments(command).flatMap(segment => tokenisations(segment).flat().map(unquote)), ...parsedTexts(command)];
  for (const token of new Set(tokens.filter(t => !/\s/.test(t)))) {
    const candidate = token.replace(/^[a-z]+=/i, '');
    if (candidate && pathForms(candidate, context, cwd).some(p => isSecretPath(p, home))) return candidate;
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
