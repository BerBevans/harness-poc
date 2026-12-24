// Spellings that reach a guarded path or command indirectly: dots in paths, symlinks, subshells,
// substitutions and nested shells.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, fakeContext, HOME, read, REPO, write } from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createContext, evaluate, resolveLinks } from '../guard.mjs';
import { commandWriteTargets, parseError, parsedCommandWords } from '../lib/command.mjs';
import { collapseDots } from '../lib/paths.mjs';

decisionTable({
  blocked: [
    ['Write to ~/.claude through ..', write(`${HOME}\\.claude\\projects\\..\\settings.json`, '{}')],
    ['Write to a workflow through .. and //', write(`${REPO}\\src\\..\\.github\\\\workflows\\ci.yml`, 'on: push')],
    ['Write through ./', write(`${REPO}\\.\\Directory.Build.props`, '<Project />')],
    ['Read of a secret through ..', read(`${REPO}\\src\\..\\.env`)],
    ['shell write through ..', bash('echo x > src/../.github/workflows/ci.yml')],
    ['subshell', bash('(cd src && git reset --hard)')],
    ['brace group', bash('{ git push --force; }')],
    ['command substitution', bash('echo $(git reset --hard)')],
    ['backticks', bash('echo `git push -f`')],
    ['bash -c', bash('bash -c "git reset --hard"')],
    ['bash -lc', bash('bash -lc "git reset --hard"')],
    ['sh -ec reading a secret', bash("sh -ec 'cat .env'")],
    ['nested subshells', bash('(cd src && (git reset --hard))')],
    ['a subshell inside a group', bash('{ (git push --force); }')],
    ['a delete inside nested subshells', bash('( ( rm .github/workflows/ci.yml ) )')],
    ['a background job', bash('true & rm .github/workflows/ci.yml')],
    ['sh -c with a separator inside the quotes', bash("sh -c 'cd src; git push --force'")],
    ['an escaped quote outside quotes', bash("echo it\\'s; git push --force")],
    ['process substitution', bash('cat <(git reset --hard)')],
    ['a write inside bash -c', bash('bash -c "echo x > .github/workflows/ci.yml"')],
    ['substitution inside bash -c', bash('bash -c "echo $(git reset --hard)"')],
    ['a guarded path in a substitution given to rm', bash('rm $(git diff --name-only -- .github)')],
    ['the same in quotes', bash('rm "$(git ls-files .editorconfig)"')],
    ['the same in backticks', bash('rm `git ls-files .github`')],
    ['the same, nested', bash('rm $(echo $(git ls-files .github))')],
    ['the same inside bash -c', bash("bash -c 'rm $(git ls-files .github)'")],
    ['the same given to git checkout', bash('git checkout HEAD~1 -- $(git diff --name-only HEAD~1 -- global.json)')],
    ['the same given to sed -i', bash("sed -i 's/error/none/' $(find . -name .editorconfig)")],
    ['a substitution as a redirection target', bash('echo x > $(echo global.json)')],
    ['a substitution attached to an option of rm', bash("rm -f$(echo ' ' global.json)")],
    ['the same given to git rm', bash("git rm -f$(echo ' ' global.json)")],
    ['the same given to git checkout', bash("git checkout -q$(echo ' ' HEAD -- global.json)")],
    ['the same given to git restore', bash("git restore -q$(echo ' ' global.json)")],
    ['the same given to sed -i', bash("sed -i$(echo ' ' s/a/b/ .git/config)")],
    ['a substitution as the only word given to cp', bash('cp $(echo /tmp/x global.json)')],
    ['bash -c --', bash("bash -c -- 'git reset --hard'")],
    ['a guarded path first in a brace list', bash('rm {src/global.json,a}')],
    ['a guarded path last in a brace list', bash('rm {a,src/global.json}')],
    ['a guarded name completed by a brace list', bash('git rm src/{a,global.json}')],
    ['a guarded path as a default', bash('rm ${x:-src/.editorconfig}')],
    ['a secret in a brace list', bash('cat {README.md,src/.env}')],
    ['a hyphenated secret in a brace list', bash('cat {README.md,.git-credentials}')],
    ['a hyphenated secret as a default', bash('cat ${x:-.git-credentials}')],
    ['a hyphenated guarded file in a brace list', bash('rm {a,stryker-config.json}')],
    ['linking to a guarded file', bash('ln -s ../Directory.Build.props src/settings.props')],
  ],
  allowed: [
    ['dots that stay outside guarded paths', write(`${REPO}\\src\\Tasks\\..\\Lists\\List.cs`, 'class L {}')],
    ['a harmless substitution given to rm', bash('rm $(git ls-files "*.tmp")')],
    ['reading a guarded file in a substitution', bash('echo "$(cat global.json)" > notes.txt')],
    ['a guarded name in backticks inside a sed script', bash("sed -i 's/`global.json`/`version.json`/' notes.md")],
    ['a harmless brace list', bash('rm src/{a,b}.cs')],
    ['a separator inside a quoted message', bash('git commit -m "fix: a; b && c"')],
    ['brackets inside a quoted message', bash('git commit -m "fix (thing)"')],
    ['bash -c with a harmless command', bash('bash -c "dotnet build"')],
    ['redirects that use &', bash('dotnet build 2>&1 | tee build.log >&2')],
  ],
});

test('bash the parser can\'t read is denied with a rewrite hint', () => {
  const reason = evaluate(bash('echo "unterminated'), fakeContext());
  assert.match(reason, /couldn't read this command as bash \(unterminated double quote/);
  assert.match(reason, /Write it out plainly/);
});

test('a bash -c line the parser can\'t read is denied too', () => {
  assert.match(evaluate(bash(`bash -c 'echo "unterminated; ls'`), fakeContext()), /couldn't read this command as bash/);
  assert.match(evaluate(bash(`sh -c 'echo "unterminated; ls'`), fakeContext()), /couldn't read this command as bash/);
  assert.match(evaluate(bash(`su -c 'echo "unterminated; ls'`), fakeContext()), /couldn't read this command as bash/);
  assert.match(evaluate(bash(`watch 'echo "unterminated; ls'`), fakeContext()), /couldn't read this command as bash/);
});

test('a bash -c after a here-document whose prose has an apostrophe is followed', () => {
  assert.ok(evaluate(bash("cat > n.md <<'EOF'\nthe docs' git note\nEOF\nbash -c 'git reset --hard'"), fakeContext()));
});

test('nesting too deep for the parser\'s reading makes the guard fail closed', () => {
  let command = 'git status';
  for (let i = 0; i < 6; i++) command = `bash -c ${JSON.stringify(command)}`;
  assert.throws(() => parsedCommandWords(command), /nests commands more than 4 deep/);
  assert.match(parseError(command), /nests commands more than 4 deep/);
});

test('collapseDots handles leading .., drive letters and the root', () => {
  assert.equal(collapseDots('c:/a/../../b'), 'c:/b');
  assert.equal(collapseDots('../a/./b//c'), '../a/b/c');
  assert.equal(collapseDots('/a/../../b'), '/b');
});

test("a $'...' string with \\' in it doesn't hide the command after it", () => {
  for (const command of [String.raw`echo $'\'';git reset --hard`, String.raw`echo $'it\'s';git push -f origin x`]) {
    assert.match(evaluate(bash(command), fakeContext()), /^Blocked: (?!.*couldn't read)/, command);
  }
  assert.equal(evaluate(bash(String.raw`printf $'it\'s\n'; git status`), fakeContext()), null);
  assert.equal(evaluate(bash(String.raw`printf $'a\tb\\'; git status`), fakeContext()), null);
});

test("$$ before a quote is the process ID, so the quote after it is a plain one", () => {
  assert.match(evaluate(bash(String.raw`echo \' $$'\' ; git push -f origin x ; echo ''`), fakeContext()), /force pushing/);
});

test('words that only appear in data are not commands', () => {
  for (const command of ["cat > notes.md <<'EOF'\nNever run git push --force; env -i drops settings.\nEOF",
    `node -e 'const rows = ["git reset --hard", "rm .editorconfig"];'`]) {
    assert.equal(evaluate(bash(command), fakeContext()), null, command);
  }
});

// A context whose realpath follows the symlinks given, as the guard's does on disk.
const linked = links => Object.assign(fakeContext(), {
  realpath: path => {
    const key = path.replace(/\\/g, '/').toLowerCase();
    return Object.entries(links).find(([from]) => key === from.toLowerCase() || key.startsWith(`${from.toLowerCase()}/`))
      ?.reduce((from, to) => to + key.slice(from.length)) ?? path;
  },
});

test('a write through a symlink to a guarded file is blocked', () => {
  const context = linked({ 'C:/Development/app/notes.txt': 'C:/Development/app/.github/workflows/ci.yml' });
  assert.ok(evaluate(write(`${REPO}\\notes.txt`, 'on: push'), context));
  assert.ok(evaluate(bash('echo x > notes.txt'), context));
  assert.equal(evaluate(write(`${REPO}\\other.txt`, 'x'), context), null);
});

test('a symlink resolving to the real ~/.claude folder maps back to it', () => {
  // ~/.claude itself is a symlink on some machines (WSL sharing the Windows folder).
  const context = linked({ 'C:/Users/dev/.claude': 'D:/shared/claude', 'C:/Development/app/x.json': 'D:/shared/claude/settings.json' });
  assert.ok(evaluate(write(`${REPO}\\x.json`, '{}'), context));
});

test('on disk, a write through a dangling link to a guarded path is blocked', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-links-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.github'));
  try {
    fs.symlinkSync(path.join(repo, '.github', 'new.yml'), path.join(repo, 'notes.yml'));
  } catch {
    t.skip('symlinks need extra rights here');
    return;
  }
  const context = createContext({});
  const input = { tool_name: 'Write', tool_input: { file_path: path.join(repo, 'notes.yml'), content: 'on: push' }, cwd: repo };
  assert.match(evaluate(input, context), /is a guardrail file/);
  assert.equal(evaluate({ tool_name: 'Bash', tool_input: { command: 'cat notes.yml > x' }, cwd: repo }, context), null);
});

test('on disk, a lone - is an operand, so cp into a - linked to a guarded folder is blocked', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-dash-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
  try {
    fs.symlinkSync(path.join(repo, '.github', 'workflows'), path.join(repo, '-'));
  } catch {
    t.skip('symlinks need extra rights here');
    return;
  }
  assert.ok(commandWriteTargets('cp evil.yml - -v').includes('-/evil.yml'));
  const input = { tool_name: 'Bash', tool_input: { command: 'cp evil.yml - -v' }, cwd: repo };
  assert.match(evaluate(input, createContext({})), /guardrail/);
});

// A word too long to be a file name (a multi-line sed script, say) or a path under a regular file
// can't exist, so it's resolved like a missing path instead of failing the whole hook closed.
const LONG_NAME = 'x'.repeat(300);

test('on disk, a path with a name past the length limit resolves its existing part', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-long-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  assert.equal(resolveLinks(path.join(repo, LONG_NAME, 'file.cs')), `${repo}/${LONG_NAME}/file.cs`);
});

test('on disk, a path under a regular file resolves the file', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-notdir-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.writeFileSync(path.join(repo, 'notes.txt'), '');
  assert.equal(resolveLinks(path.join(repo, 'notes.txt', 'child')), `${repo}/notes.txt/child`);
});

test('on disk, a link above a name past the length limit is still followed', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-long-link-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
  try {
    fs.symlinkSync(path.join(repo, '.github', 'workflows'), path.join(repo, 'flows'));
  } catch {
    t.skip('symlinks need extra rights here');
    return;
  }
  assert.equal(resolveLinks(path.join(repo, 'flows', LONG_NAME)), `${repo}/.github/workflows/${LONG_NAME}`);
});

test('on disk, a path the guard may not look into still fails closed', t => {
  if (process.getuid?.() === 0) {
    t.skip('root reads any folder');
    return;
  }
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-noaccess-'));
  fs.mkdirSync(path.join(repo, 'locked'));
  fs.chmodSync(path.join(repo, 'locked'), 0o000);
  t.after(() => {
    fs.chmodSync(path.join(repo, 'locked'), 0o700);
    fs.rmSync(repo, { recursive: true, force: true });
  });
  assert.throws(() => resolveLinks(path.join(repo, 'locked', 'file.cs')), { code: 'EACCES' });
});

test('on disk, a multi-line sed edit with a long script is checked, not failed closed', t => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-sed-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, 'tests'));
  fs.writeFileSync(path.join(repo, 'tests', 'AccessApp.cs'), 'class AccessApp {}\n');
  const script = 's|new HttpClient()|new HttpClient(handler)|\n'.repeat(12);
  const input = { tool_name: 'Bash', tool_input: { command: `sed -i '${script}' tests/AccessApp.cs` }, cwd: repo };
  assert.equal(evaluate(input, createContext({})), null);
});

test('on disk, a .. after a part that does not exist still finds the link it reaches', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-dotdot-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'notes.txt'), '');
  try {
    fs.symlinkSync(path.join(repo, '.github', 'workflows'), path.join(repo, 'flows'));
  } catch {
    t.skip('symlinks need extra rights here');
    return;
  }
  for (const before of ['missing', 'notes.txt', LONG_NAME]) {
    const input = { tool_name: 'Write', tool_input: { file_path: `${repo}/${before}/../flows/ci.yml`, content: 'on: push' }, cwd: repo };
    assert.match(evaluate(input, createContext({})), /is a guardrail file/, before.slice(0, 20));
  }
});
