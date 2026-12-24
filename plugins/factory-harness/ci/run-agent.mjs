// Runs one headless agent with the harness plugin loaded, and fails if the plugin didn't load.
//
// A headless run ignores marketplaces declared in the repository and drops a plugin without any
// error, so the agent would work without the guard hook. The first event in the stream, system/init,
// lists the loaded plugins: unless factory-harness loaded from the folder given to --plugin-dir, the
// run is killed before the agent can act. The kill races the agent in principle, but init arrives
// before the first request to the model, and the CI checks backstop every hook rule.
//
// The stream is the session transcript, so it goes to a file, never to the job log, which is public
// on a public repo. The log gets a summary only.
//
// The agent runs in dontAsk mode, so any tool call its role's list doesn't allow is refused. The list
// may not grant a file tool or Bash without a path or command, and a fixed deny list, which no
// caller can change, fences the file tools away from the places on a runner that hold secrets or
// the harness itself. Deny rules beat allow rules. Bash can still read anything, so the role lists
// keep it narrow, and the steps that post an agent's output check it for secrets.
//
// Telemetry is Claude Code's OpenTelemetry export of metrics, events and, when asked for, traces, never
// content: the run sets every OTEL_ variable itself, so a caller's job environment can't switch prompt
// or tool logging on. With traces on, the run joins its issue's trace (trace.mjs).
//
// Usage: node run-agent.mjs <tool folder> <transcript file>
// Environment: AGENT_PROMPT, PLUGIN_DIR, AGENT_MAX_TURNS, AGENT_ALLOWED_TOOLS (one rule per line),
// optional AGENT_MODEL, AGENT_EFFORT, AGENT_ROLE, AGENT_OTEL_ENDPOINT, AGENT_OTEL_HEADERS,
// AGENT_OTEL_TRACES (true or false, the default) and AGENT_TRACE_REPOSITORY (the product repo, when the
// job runs in another), plus
// CLAUDE_CODE_OAUTH_TOKEN, FACTORY_ISSUE and FACTORY_BASE_SHA (required), and FACTORY_START_SHA (optional,
// the commit the run starts from when it isn't the base, for the Stop hook), which pass through. The run
// sets FACTORY_DOTNET=container, so the hooks build and test only in the container.
// AGENT_PRODUCT_CLAUDE_MD (true, the default, or false) appends the product's CLAUDE.md, read from
// the base commit in the current folder, to the system prompt.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { COMMIT_SHA, plumbingEnvironment, readAtCommit } from './dotnet.mjs';
import { runIfMain } from './lib/pull-request.mjs';
import { agentSpans, agentTrace, sendSpans } from './trace.mjs';

export const CLAUDE_CODE_VERSION = '2.1.354';
export const PLUGIN_NAME = 'factory-harness';

// The runner's file commands. Code the agent runs could append to them and change later steps in
// the job, including ones that hold a token, so the agent never learns where they are.
export const RUNNER_FILE_COMMANDS = ['GITHUB_ENV', 'GITHUB_PATH', 'GITHUB_OUTPUT', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY'];

export const withoutRunnerFileCommands = env =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !RUNNER_FILE_COMMANDS.includes(name)));

// Git settings for every git command the agent and its hooks run. Code the agent writes can plant a
// nested repo whose own config names a command (core.fsmonitor, a clean filter); host git runs it
// when it looks inside. Settings given through the environment beat any repo's own config and pass
// down to git's child processes, so git stays out of nested repos and off fsmonitor. `git add` of a
// nested repo still runs its filters, so the container wrapper also removes nested repos.
// safe.bareRepository=explicit stops git finding a bare repo (HEAD, objects/, refs/ under any name)
// from a folder inside it and reading that folder's config.
export const GIT_SETTINGS = [
  ['core.fsmonitor', 'false'], ['diff.ignoreSubmodules', 'all'], ['submodule.recurse', 'false'], ['safe.bareRepository', 'explicit'],
];

/** GIT_SETTINGS as GIT_CONFIG_COUNT, GIT_CONFIG_KEY_n and GIT_CONFIG_VALUE_n. */
export const gitEnvironment = () => Object.fromEntries([
  ['GIT_CONFIG_COUNT', String(GIT_SETTINGS.length)],
  ...GIT_SETTINGS.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]]),
]);

// The Bash tool's default and longest timeouts, past the build wrapper's 30 minutes, so a long build or
// test run isn't cut off at the tool's default 2 minutes. A shorter one the agent asks for is still
// allowed; the guard's sweep removes the container a killed wrapper leaves.
export const BASH_TIMEOUTS = { BASH_DEFAULT_TIMEOUT_MS: String(35 * 60 * 1000), BASH_MAX_TIMEOUT_MS: String(35 * 60 * 1000) };

/**
 * The environment the agent (and so its hooks) runs with: without the runner's file commands or the
 * caller's GIT_CONFIG_* or R2_* settings, and with FACTORY_DOTNET=container, background tasks off, the
 * shell kept in the checkout and GIT_SETTINGS set last, so a caller can't switch them off. Background
 * tasks off: the agent reads only while nothing of its code runs in the build container (the guard's
 * factory-background rule backs it). Shell kept in the checkout: a `./` allow rule follows the shell's
 * folder, so after a `cd` into a subfolder the agent could no longer write `.factory/run` (issue #147's
 * spec round, 2026-12-19). Throws without a full FACTORY_BASE_SHA, which the hooks need to pin the build
 * image.
 */
export function agentEnvironment(env) {
  if (!COMMIT_SHA.test(env.FACTORY_BASE_SHA ?? '')) {
    throw new Error('FACTORY_BASE_SHA must be the full SHA of the trusted commit the run starts from, so the hooks can pin the build image.');
  }
  const callers = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('GIT_CONFIG') && !name.startsWith('R2_') && name !== 'TRANSCRIPT_PRIVATE_KEY'));
  return withoutRunnerFileCommands({ ...callers, FACTORY_DOTNET: 'container', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1', ...BASH_TIMEOUTS, ...gitEnvironment() });
}

/** Installs the pinned Claude Code into `toolDir`, unless it's there already. Returns the command to run. */
export function installClaudeCode(toolDir, runNpm = args => spawnSync('npm', args, { encoding: 'utf8' })) {
  const command = path.join(toolDir, 'node_modules', '.bin', 'claude');
  if (fs.existsSync(command)) return command;
  const result = runNpm(['install', '--prefix', toolDir, '--no-save', `@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`]);
  if (result.status !== 0) throw new Error(`Installing Claude Code ${CLAUDE_CODE_VERSION} failed: ${result.stderr || result.stdout}`);
  return command;
}

// Tools that must name a path or command in an allow rule. A bare rule allows them everywhere.
const UNFENCED_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'NotebookEdit'];

// A bare tool, or a specifier with nothing left once wildcards, slashes, `~` and the legacy `:*`
// prefix suffix are removed: Bash(:*), Read(//**/*) and Read(~) all reach everything.
const grantsEverything = rule => {
  if (UNFENCED_TOOLS.includes(rule)) return true;
  const specifier = /^\w+\((.*)\)$/s.exec(rule)?.[1];
  return specifier !== undefined && specifier.replace(/:\*|[*/~\s]/g, '') === '';
};

/** Parses the role's allow rules, one per line. Throws on a rule that grants a tool everywhere. */
export function parseAllowedTools(text) {
  const rules = String(text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (rules.length === 0) throw new Error('AGENT_ALLOWED_TOOLS is empty. List the tools the role needs.');
  const bare = rules.find(grantsEverything);
  if (bare) throw new Error(`"${bare}" allows the tool everywhere. Name a path, such as Read(./**), or a command.`);
  return rules;
}

/** Parses AGENT_PRODUCT_CLAUDE_MD: unset or true is on, false is off, anything else throws. */
export function parseProductClaudeMd(text) {
  if (text === undefined || text === 'true') return true;
  if (text === 'false') return false;
  throw new Error(`AGENT_PRODUCT_CLAUDE_MD must be true or false, not "${text}".`);
}

export const PRODUCT_CLAUDE_MD_LIMIT = 16 * 1024;

/**
 * The product's CLAUDE.md as committed at `sha`, or null when there is none or it's blank. It's read
 * from the base commit, never the worktree, so nothing a run commits or plants changes what the next
 * run is told. Claude Code may still load the worktree's own copies (a subfolder's on demand), so
 * changedInstructionFiles fails the run first if any differs from the base commit. A link, a folder
 * or a submodule by that name, a file over the limit, or an @ import (which would pull in a file the
 * agent can edit) fails the run rather than being skipped.
 */
export function productClaudeMd(repo, sha, run = spawnSync) {
  if (!COMMIT_SHA.test(sha ?? '')) throw new Error(`FACTORY_BASE_SHA must be a full commit SHA, not "${sha}".`);
  const listing = run('git', ['-C', repo, 'ls-tree', '-z', sha, '--', 'CLAUDE.md'], { encoding: 'utf8', env: plumbingEnvironment() });
  if (listing.status !== 0) throw new Error(`Couldn't look for CLAUDE.md at ${sha}: ${(listing.stderr ?? '').trim()}`);
  if (listing.stdout === '') return null;
  const mode = listing.stdout.split(' ')[0];
  if (mode !== '100644' && mode !== '100755') {
    throw new Error(`CLAUDE.md at ${sha} isn't a regular file (mode ${mode}), so it can't be passed to the agent.`);
  }
  const text = readAtCommit(repo, sha, 'CLAUDE.md', run);
  const size = Buffer.byteLength(text, 'utf8');
  if (size > PRODUCT_CLAUDE_MD_LIMIT) {
    throw new Error(`CLAUDE.md at ${sha} is ${size} bytes, over the ${PRODUCT_CLAUDE_MD_LIMIT}-byte limit for agent runs. Shorten it.`);
  }
  if (text.includes('\0')) throw new Error(`CLAUDE.md at ${sha} holds a NUL byte, so it can't be passed to the agent.`);
  if (IMPORT.test(text)) throw new Error(`CLAUDE.md at ${sha} has an @ import or mention, which would pull in a file the agent can edit. Remove it.`);
  return text.trim() === '' ? null : text;
}

// An @ import, which Claude Code expands; a GitHub handle or a Razor directive in prose fails too.
const IMPORT = /(^|\s)@[^\s@]/;

// The instruction files Claude Code or another agent tool loads, matched by name in any case.
export const INSTRUCTION_FILE_NAMES = new Set(['claude.md', 'claude.local.md', 'agents.md']);

/**
 * The worktree's instruction files that differ from the base commit, aren't in it, or hold an @
 * import, as repo-relative paths. The walk doesn't follow links and skips .git. Claude Code loads a subfolder's
 * CLAUDE.md as soon as the agent touches a file there, whatever --setting-sources says, so a copy
 * left on the branch by an earlier run, or written by code it built, would instruct this one.
 */
export function changedInstructionFiles(repo, sha, run = spawnSync) {
  if (!COMMIT_SHA.test(sha ?? '')) throw new Error(`FACTORY_BASE_SHA must be a full commit SHA, not "${sha}".`);
  const listing = run('git', ['-C', repo, 'ls-tree', '-r', '-z', '--name-only', sha], { encoding: 'utf8', env: plumbingEnvironment() });
  if (listing.status !== 0) throw new Error(`Couldn't list the files at ${sha}: ${(listing.stderr ?? '').trim()}`);
  const committed = new Set(listing.stdout.split('\0').filter(Boolean));
  const changed = [];
  const walk = relative => {
    for (const entry of fs.readdirSync(path.join(repo, relative), { withFileTypes: true })) {
      const file = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (entry.name !== '.git') walk(file); continue; }
      if (!INSTRUCTION_FILE_NAMES.has(entry.name.toLowerCase())) continue;
      const text = entry.isFile() && committed.has(file) ? fs.readFileSync(path.join(repo, file), 'utf8') : null;
      if (text === null || text !== readAtCommit(repo, sha, file, run) || IMPORT.test(text)) changed.push(file);
    }
  };
  walk('');
  return changed.sort();
}

/** Parses the turn cap. Throws unless it's a positive whole number. */
export function parseMaxTurns(text) {
  if (!/^[1-9]\d*$/.test(String(text ?? ''))) throw new Error(`AGENT_MAX_TURNS must be a positive whole number, not "${text}".`);
  return Number(text);
}

/**
 * The fixed deny rules. Read rules cover the tools that read files, and Edit rules cover Write.
 * An absolute path is written with a leading //. The runner's temp folder holds the event payload,
 * which has every comment on the issue, and the transcript; the plugin folder holds the guard hook.
 * A `.git` anywhere in the worktree is git's config, hooks and repos, which host git trusts.
 * Subagents (Agent, once Task) are denied: no role uses them, and several run at once, so one could
 * read while another's build runs in the container.
 * git's --output writes a file anywhere on the runner, the harness's own scripts included, and an allow
 * rule for git log would let it. The guard hook blocks it too. Claude Code's docs say a deny rule isn't
 * a security boundary, so this doesn't replace the guard.
 */
export function deniedTools({ runnerTemp, pluginDir }) {
  const absolute = folder => `/${path.resolve(folder)}/**`;
  const places = ['//proc/**', '//sys/**', '//dev/**', '//run/**', '//etc/**',
    '~/.ssh/**', '~/.config/**', '~/.gitconfig', '~/.claude/**', '~/.claude.json',
    absolute(runnerTemp), absolute(pluginDir)];
  const git = ['./.git/**', './**/.git/**', './**/.git'].map(place => `Edit(${place})`);
  const gitOutput = ['diff', 'log', 'show'].map(command => `Bash(git ${command} *--output*)`);
  return [...places.flatMap(place => [`Read(${place})`, `Edit(${place})`]), ...git, ...gitOutput, 'Agent', 'Task'];
}

// Claude Code's switches that put content (prompts, tool inputs and outputs, responses, request
// bodies) into telemetry. Each is set off explicitly.
export const CONTENT_SWITCHES = [
  'OTEL_LOG_USER_PROMPTS', 'OTEL_LOG_TOOL_DETAILS', 'OTEL_LOG_TOOL_CONTENT',
  'OTEL_LOG_ASSISTANT_RESPONSES', 'OTEL_LOG_RAW_API_BODIES',
];

// Claude Code's own telemetry switches, beta ones and aliases included. BETA_TRACING_ENDPOINT would
// send logs and traces somewhere other than the run's endpoint. An inherited TRACEPARENT would put the
// run in a trace of the caller's choosing.
export const TELEMETRY_SWITCHES = [
  'CLAUDE_CODE_ENABLE_TELEMETRY', 'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA', 'ENABLE_ENHANCED_TELEMETRY_BETA',
  'ENABLE_BETA_TRACING_DETAILED', 'BETA_TRACING_ENDPOINT', 'CLAUDE_CODE_ENABLE_FEEDBACK_SURVEY_FOR_OTEL',
  'TRACEPARENT', 'TRACESTATE', 'CLAUDE_CODE_PROPAGATE_TRACEPARENT',
];

const isTelemetrySetting = name => name.startsWith('OTEL_') || TELEMETRY_SWITCHES.includes(name);

/**
 * The harness version the caller pinned: the ref in the folder GitHub downloads an action to,
 * _actions/<owner>/<repo>/<ref>. A run from a checkout has no such folder, so it says checkout.
 */
export const harnessVersion = pluginDir =>
  /\/_actions\/[^/]+\/[^/]+\/(.+)\/plugins\/factory-harness\/?$/.exec((pluginDir ?? '').replaceAll('\\', '/'))?.[1] ?? 'checkout';

const runAttributes = env => ({
  // The workstation launchers send wsl or admin to the same Grafana stack.
  'claude.origin': 'factory',
  'factory.role': env.AGENT_ROLE,
  'factory.model': env.AGENT_MODEL || 'default',
  'factory.effort': env.AGENT_EFFORT || 'default',
  'factory.harness_version': harnessVersion(env.PLUGIN_DIR),
  'factory.claude_code_version': CLAUDE_CODE_VERSION,
  'factory.issue': env.FACTORY_ISSUE,
  'github.repository': env.GITHUB_REPOSITORY,
  'github.run_id': env.GITHUB_RUN_ID,
});

/** OTEL_RESOURCE_ATTRIBUTES for the run, so metrics split by role, model, effort, versions, issue and workflow run. */
export function resourceAttributes(env) {
  return Object.entries(runAttributes(env))
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join(',');
}

/**
 * OTLP headers with each name and value URL-decoded. The OpenTelemetry convention percent-encodes
 * them (Authorization=Basic%20...), but Claude Code 2.1.310 sends them as given, so Grafana got
 * "Basic%20..." and refused it. A value already decoded is unchanged. Never echoes the headers.
 */
export function decodeHeaders(headers, setting = 'AGENT_OTEL_HEADERS') {
  return headers.split(',').map(pair => pair.trim()).filter(Boolean).map(pair => {
    const equals = pair.indexOf('=');
    if (equals < 1) throw new Error(`${setting} must be name=value pairs, comma-separated.`);
    let decoded;
    try {
      decoded = `${decodeURIComponent(pair.slice(0, equals)).trim()}=${decodeURIComponent(pair.slice(equals + 1)).trim()}`;
    } catch {
      throw new Error(`${setting} holds a malformed percent-encoding.`);
    }
    // Claude Code splits on commas without decoding, so a decoded comma would split a value.
    if (decoded.includes(',')) throw new Error(`${setting} holds an encoded comma, which can't be sent.`);
    return decoded;
  }).join(',');
}

/** Decoded OTLP headers as an object, for fetch. */
export const headersObject = decoded =>
  Object.fromEntries(decoded.split(',').filter(Boolean).map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

/**
 * The agent's environment: the caller's, with every telemetry setting replaced by the run's own.
 * Telemetry is off unless AGENT_OTEL_ENDPOINT is set, and traces unless AGENT_OTEL_TRACES is true too.
 * Returns { env, summary, trace }: trace holds what sending the run's own span needs, or is null.
 */
export function telemetryEnvironment(env) {
  const { AGENT_OTEL_ENDPOINT: endpoint, AGENT_OTEL_HEADERS: headers, AGENT_OTEL_TRACES: traces, AGENT_TRACE_REPOSITORY: _, ...rest } = env;
  if (!['', 'true', 'false'].includes(traces ?? '')) throw new Error(`AGENT_OTEL_TRACES must be true or false, not "${traces}".`);
  const clean = Object.fromEntries(Object.entries(rest).filter(([name]) => !isTelemetrySetting(name)));
  if (!endpoint) {
    if (headers) throw new Error('AGENT_OTEL_HEADERS is set without AGENT_OTEL_ENDPOINT. Set both, or neither.');
    return { env: { ...clean, CLAUDE_CODE_ENABLE_TELEMETRY: '0' }, summary: 'Telemetry is off: no endpoint was given.', trace: null };
  }
  let host;
  try {
    host = new URL(endpoint).host;
  } catch {
    throw new Error('AGENT_OTEL_ENDPOINT is not a URL.');
  }
  const decoded = headers ? decodeHeaders(headers) : '';
  const ids = traces === 'true' ? agentTrace(env) : null;
  const noTrace = traces === 'true' ? ' No trace: the issue number, repository or run ID is missing.' : '';
  return {
    env: {
      ...clean,
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      OTEL_METRICS_EXPORTER: 'otlp',
      // Claude Code defaults to delta. Grafana Cloud accepts the request, keeps target_info and
      // discards delta data points as otlp_parse_error, so no claude_code metric arrives.
      OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE: 'cumulative',
      OTEL_LOGS_EXPORTER: 'otlp',
      ...(ids
        ? { OTEL_TRACES_EXPORTER: 'otlp', CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1', TRACEPARENT: ids.traceparent }
        : { OTEL_TRACES_EXPORTER: 'none' }),
      OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      OTEL_EXPORTER_OTLP_ENDPOINT: endpoint,
      ...(decoded ? { OTEL_EXPORTER_OTLP_HEADERS: decoded } : {}),
      OTEL_RESOURCE_ATTRIBUTES: resourceAttributes(env),
      ...Object.fromEntries(CONTENT_SWITCHES.map(name => [name, '0'])),
    },
    summary: `Telemetry: metrics${ids ? ', events and traces' : ' and events'} to ${host}, content off.${ids ? '' : noTrace}`,
    trace: ids && {
      ids, endpoint,
      headers: headersObject(decoded),
    },
  };
}

const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** The effort level, or undefined for the model's default. An unknown one fails, or a typo could run at the default unnoticed. */
export function parseEffort(text) {
  if (!text) return undefined;
  if (!EFFORT_LEVELS.includes(text)) throw new Error(`The effort level must be one of ${EFFORT_LEVELS.join(', ')}, not "${text}".`);
  return text;
}

/**
 * Claude Code's arguments. No --bare: bare mode ignores CLAUDE_CODE_OAUTH_TOKEN. An empty
 * --setting-sources loads no user, project or local settings file, so a checked-out
 * .claude/settings.json can't add hooks (which run with this step's environment), env values that
 * get past the telemetry strip, or allow rules that get past the fence. It isn't documented to keep
 * out the worktree's CLAUDE.md, so changedInstructionFiles makes any copy there match the base commit.
 */
export function agentArguments({ prompt, pluginDir, model, effort, maxTurns, allowedTools, deny, instructions }) {
  return [
    '-p', prompt,
    // One word, so a file that starts with - or --- (front matter) is never read as an option.
    ...(instructions ? [`--append-system-prompt=${instructions}`] : []),
    '--setting-sources', '',
    '--plugin-dir', pluginDir,
    '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'dontAsk',
    '--max-turns', String(maxTurns),
    '--allowedTools', ...allowedTools,
    '--disallowedTools', ...deny,
    ...(model ? ['--model', model] : []),
    ...(effort ? ['--effort', effort] : []),
  ];
}

/** Returns why the init event shows the plugin didn't load properly, or null if it did. */
export function initProblem(init, pluginDir) {
  const errors = init.plugin_errors ?? [];
  if (errors.length > 0) {
    return `Claude Code reported plugin errors: ${errors.map(error => error.message).join('; ')}`;
  }
  const expected = path.resolve(pluginDir);
  const loaded = (init.plugins ?? []).find(plugin => plugin.name === PLUGIN_NAME);
  if (!loaded) return `The ${PLUGIN_NAME} plugin didn't load, so the agent would run without the harness hooks.`;
  if (path.resolve(loaded.path) !== expected) {
    return `The ${PLUGIN_NAME} plugin loaded from ${loaded.path}, not from ${expected}.`;
  }
  return null;
}

const describeResult = result =>
  `${result.subtype} after ${result.num_turns ?? '?'} turns in ${Math.round((result.duration_ms ?? 0) / 1000)}s`;

// Claude Code reports some failures, such as a rejected token, with subtype success and is_error set,
// and puts the error in result. For an error, result is the reason, not the agent's work.
const errorDetail = result => {
  if (!result.is_error) return '';
  const status = result.api_error_status ? ` API status ${result.api_error_status}.` : '';
  const reason = typeof result.result === 'string' ? ` ${result.result.slice(0, 300)}` : '';
  return status + reason;
};

/**
 * Starts the agent, checks the init event and copies the stream to the transcript file.
 * Resolves to { passed, lines } for runIfMain.
 */
export function runAgent({ command, args, pluginDir, transcriptFile, env = process.env }) {
  return new Promise(resolve => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const transcript = fs.createWriteStream(transcriptFile);
    const lines = [];
    let init = null;
    let result = null;
    let problem = null;

    const fail = message => {
      problem ??= message;
      child.kill('SIGKILL');
    };

    readline.createInterface({ input: child.stdout }).on('line', line => {
      transcript.write(`${line}\n`);
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return fail('Claude Code wrote a line that isn\'t JSON to its stream.');
      }
      if (!init) {
        if (event.type !== 'system' || event.subtype !== 'init') return fail('The first event wasn\'t system/init, so the plugin check couldn\'t run.');
        init = event;
        const initError = initProblem(event, pluginDir);
        if (initError) return fail(initError);
        lines.push(`Claude Code ${event.claude_code_version} loaded ${PLUGIN_NAME} from ${pluginDir}.`);
      } else if (event.type === 'result') {
        result = event;
      }
    });

    child.on('error', error => fail(`Claude Code didn't start: ${error.message}`));
    const outcome = code => {
      if (problem) return { passed: false, lines: [...lines, `::error::${problem}`] };
      if (!init) return { passed: false, lines: [...lines, '::error::The stream ended before system/init, so the plugin check couldn\'t run.'] };
      if (!result) return { passed: false, lines: [...lines, `::error::Claude Code exited with code ${code} and no result.`] };
      if (result.is_error || result.subtype !== 'success' || code !== 0) {
        return { passed: false, lines: [...lines, `::error::The agent run failed: ${describeResult(result)}, exit code ${code}.${errorDetail(result)}`] };
      }
      const tokens = result.usage?.output_tokens;
      // The models that answered, which an alias or a fallback can make different from the one asked for.
      const models = Object.keys(result.modelUsage ?? {}).join(', ');
      return { passed: true, lines: [...lines, `The agent finished: ${describeResult(result)}${tokens === undefined ? '' : `, ${tokens} output tokens`}${models ? `, on ${models}` : ''}.`] };
    };

    // Resolve only once the transcript is fully written, so none of it is lost.
    child.on('close', code => transcript.end(() => resolve(outcome(code))));
  });
}

await runIfMain(import.meta.url, async env => {
  const [toolDir, transcriptFile] = process.argv.slice(2);
  if (!toolDir || !transcriptFile) throw new Error('Usage: run-agent.mjs <tool folder> <transcript file>');
  if (!env.AGENT_PROMPT) throw new Error('AGENT_PROMPT is empty.');
  if (!env.PLUGIN_DIR) throw new Error('PLUGIN_DIR is empty.');
  if (!env.CLAUDE_CODE_OAUTH_TOKEN) throw new Error('CLAUDE_CODE_OAUTH_TOKEN is empty, so the run would fall back to other credentials or fail.');
  if (!env.RUNNER_TEMP) throw new Error('RUNNER_TEMP is empty, so the deny list can\'t fence the runner\'s temp folder.');
  // The event payload holds every comment on the issue, strangers' included, so the agent never sees
  // it. The runner only rewrites it between steps, so it stays gone for the run.
  if (env.GITHUB_EVENT_PATH) {
    fs.rmSync(env.GITHUB_EVENT_PATH, { force: true });
    if (fs.existsSync(env.GITHUB_EVENT_PATH)) throw new Error('The event payload file could not be deleted, so the agent can\'t start.');
  }

  const changed = changedInstructionFiles(process.cwd(), env.FACTORY_BASE_SHA);
  if (changed.length > 0) {
    throw new Error(`The worktree's instruction files must match the base commit, and hold no @ import, which these don't: ${changed.join(', ')}. Claude Code would load them, so the agent can't start.`);
  }
  const instructions = parseProductClaudeMd(env.AGENT_PRODUCT_CLAUDE_MD) ? productClaudeMd(process.cwd(), env.FACTORY_BASE_SHA) : null;
  const instructionsLine = instructions
    ? `Appended the product's CLAUDE.md from the base commit (${Buffer.byteLength(instructions, 'utf8')} bytes).`
    : env.AGENT_PRODUCT_CLAUDE_MD === 'false' ? 'The product\'s CLAUDE.md is off for this run.' : 'The base commit has no CLAUDE.md, or a blank one, so nothing was appended.';
  const command = installClaudeCode(toolDir);
  const args = agentArguments({
    instructions,
    prompt: env.AGENT_PROMPT,
    pluginDir: env.PLUGIN_DIR,
    model: env.AGENT_MODEL,
    effort: parseEffort(env.AGENT_EFFORT),
    maxTurns: parseMaxTurns(env.AGENT_MAX_TURNS),
    allowedTools: parseAllowedTools(env.AGENT_ALLOWED_TOOLS),
    deny: deniedTools({ runnerTemp: env.RUNNER_TEMP, pluginDir: env.PLUGIN_DIR }),
  });
  const telemetry = telemetryEnvironment(agentEnvironment(env));
  fs.mkdirSync(path.dirname(transcriptFile), { recursive: true });
  const startedAt = Date.now();
  const result = await runAgent({ command, args, pluginDir: env.PLUGIN_DIR, transcriptFile, env: telemetry.env });
  const { trace } = telemetry;
  const traceLines = trace ? [await sendSpans({
    endpoint: trace.endpoint,
    headers: trace.headers,
    body: agentSpans({ trace: trace.ids, issue: env.FACTORY_ISSUE, role: env.AGENT_ROLE, startedAt, endedAt: Date.now(), passed: result.passed, attributes: runAttributes(env) }),
  })] : [];
  return { ...result, lines: [telemetry.summary, instructionsLine, ...result.lines, ...traceLines] };
});
