#!/usr/bin/env node
// PreToolUse guard: runs every rule against the tool call and denies on the first match.
// Fails closed: unreadable input or an error inside a rule denies the call.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { describeChange } from './lib/change.mjs';
import { denyToolUse, isEntryPoint, parseInput, readStdin, writeOutput } from './lib/hook-io.mjs';
import { nextStepAfterBlock } from './lib/next-step.mjs';
import { foreignShellLines, parseError } from './lib/command.mjs';
import * as claudeConfig from './rules/claude-config.mjs';
import * as guardrailFiles from './rules/guardrail-files.mjs';
import * as secrets from './rules/secrets.mjs';
import * as suppressions from './rules/suppressions.mjs';
import * as destructiveGit from './rules/destructive-git.mjs';
import * as gitConfig from './rules/git-config.mjs';
import * as gitHostReads from './rules/git-host-reads.mjs';
import * as windowsPrograms from './rules/windows-programs.mjs';
import * as factoryBackground from './rules/factory-background.mjs';
import { sweepBeforeCall } from './lib/container-sweep.mjs';
import { findCommit } from './format-on-commit.mjs';

const RULES = [claudeConfig, guardrailFiles, secrets, suppressions, gitConfig, destructiveGit, gitHostReads, factoryBackground];

// Commands longer than this are denied before any rule reads them. The rules' cost grows faster
// than the command's length, and a hook that runs past its timeout blocks the call anyway, so this
// keeps the guard well inside its time with a message that says what to do. The longest command
// seen in real sessions is about 10 KB.
export const MAX_COMMAND_BYTES = 32 * 1024;

// A $'...' string with \' in it. The bash split reads one, but in PowerShell, and in lines a bash
// command gives to pwsh or cmd, the text rules are all there is, so such a line is denied.
const ANSI_QUOTE_WITH_ESCAPED_QUOTE = /\$'(?:[^'\\]|\\[^'])*\\'/;

/** Returns a denial reason, or null to allow. */
export function evaluate(input, context) {
  const change = describeChange(input, context);
  if (change.command && Buffer.byteLength(change.command, 'utf8') > MAX_COMMAND_BYTES) {
    return `Blocked: this command is longer than the guard checks (${MAX_COMMAND_BYTES / 1024} KB). ` +
      'Write the script to a file with the Write tool and run the file, or split the command into smaller ones. ' +
      nextStepAfterBlock(context.env);
  }
  // First, so PowerShell and cmd lines are denied for what they are before the text rules misread them.
  const windows = windowsPrograms.check(change, context);
  if (windows) return windows;
  const textOnlyLines = !change.command ? [] : change.tool === 'Bash' ? foreignShellLines(change.command) : [change.command];
  if (textOnlyLines.some(line => ANSI_QUOTE_WITH_ESCAPED_QUOTE.test(line))) {
    return "Blocked: this PowerShell or cmd line has a $'...' string with \\' in it, which the guard can't split. " +
      `Write it without one. ${nextStepAfterBlock(context.env)}`;
  }
  for (const rule of RULES) {
    const reason = rule.check(change, context);
    if (reason) return reason;
  }
  // Bash the parser can't read could hide a command from the rules' bash reading, so it's denied.
  // PowerShell is left to the text rules.
  const unreadable = change.tool === 'Bash' && change.command ? parseError(change.command) : null;
  if (unreadable) {
    return `Blocked: the guard couldn't read this command as bash (${unreadable}), so it can't tell what it runs. ` +
      'Write it out plainly (simpler quoting, a file for long scripts) and try again. If it can\'t be written so the ' +
      `guard can read it, stop. ${nextStepAfterBlock(context.env)}`;
  }
  return null;
}

/**
 * Follows symlinks in the longest part of the path that exists, dangling ones included (a link to
 * a file not yet created), so a write through the link is checked against its target. Null if no
 * part of the path exists.
 */
export function resolveLinks(filePath, hops = 0) {
  if (hops > 40) return null;
  let existing = filePath;
  let rest = '';
  while (!lstatIfPossible(existing)) {
    const cut = Math.max(existing.lastIndexOf('/'), existing.lastIndexOf('\\'));
    if (cut <= 0) return null;
    rest = existing.slice(cut) + rest;
    existing = existing.slice(0, cut);
  }
  try {
    return fs.realpathSync.native(existing) + rest;
  } catch {
    // realpath fails on a dangling link: follow it by hand.
    const parent = path.dirname(existing);
    const realParent = resolveLinks(parent, hops + 1) ?? parent;
    return resolveLinks(path.resolve(realParent, fs.readlinkSync(existing)) + rest, hops + 1);
  }
}

// A path that can't exist as written: a name past the system's length limit (a sed script or other
// long word read as a path) or one under a regular file. Anything else, such as no permission,
// still throws, so the guard fails closed.
const IMPOSSIBLE_PATH = new Set(['ENAMETOOLONG', 'ENOTDIR']);

/** The path's lstat, or undefined if it doesn't exist or can't exist. */
function lstatIfPossible(filePath) {
  try {
    return fs.lstatSync(filePath, { throwIfNoEntry: false });
  } catch (error) {
    if (IMPOSSIBLE_PATH.has(error.code)) return undefined;
    throw error;
  }
}

export function createContext(env = process.env) {
  // One hook call checks one tool call, so a path's resolution is kept for the rest of the call.
  const resolved = new Map();
  return {
    home: os.homedir(),
    env,
    realpath: filePath => {
      const key = String(filePath);
      if (!resolved.has(key)) resolved.set(key, resolveLinks(key));
      return resolved.get(key);
    },
    readFile: filePath => {
      try {
        return fs.readFileSync(filePath, 'utf8');
      } catch {
        return null;
      }
    },
    currentBranch: directory => {
      const result = spawnSync('git', ['-C', directory, 'branch', '--show-current'], { encoding: 'utf8', timeout: 5000 });
      return result.status === 0 ? result.stdout.trim() : null;
    },
  };
}

// A commit the format hook formats in a build container while the guard runs. A command the parser
// can't read counts as none, so containers are removed and the format, which fails open, may be cut short.
export function formatsAlongside(input) {
  const command = input.tool_input?.command;
  if (!['Bash', 'PowerShell'].includes(input.tool_name) || typeof command !== 'string') return false;
  try {
    return findCommit(command, input.cwd) !== null;
  } catch {
    return false;
  }
}

async function main() {
  const context = createContext();
  const input = parseInput(await readStdin());
  if (!input) {
    writeOutput(denyToolUse(`Blocked: the guard hook could not parse its input, so it failed closed. ${nextStepAfterBlock(context.env)}`));
    return;
  }

  try {
    // First, so no rule reads the worktree while a build container could still be writing to it.
    const reason = sweepBeforeCall(context.env, { formatsAlongside: formatsAlongside(input) }) ?? evaluate(input, context);
    if (reason) writeOutput(denyToolUse(reason));
  } catch (error) {
    writeOutput(denyToolUse(`Blocked: the guard hook hit an error (${error.message}), so it failed closed. ${nextStepAfterBlock(context.env)}`));
  }
}

if (isEntryPoint(import.meta.url)) await main();
