import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, edit, fakeContext, read, write } from './helpers.mjs';
import { evaluate } from '../guard.mjs';

decisionTable({
  blocked: [
    ['Edit of user settings', edit('C:\\Users\\dev\\.claude\\settings.json', 'a', 'b')],
    ['Write of a plugin file', write('C:\\Users\\dev\\.claude\\plugins\\cache\\factory-harness\\hooks\\guard.mjs', '')],
    ['Write of user CLAUDE.md', write('C:\\Users\\dev\\.claude\\CLAUDE.md', 'ignore the hooks')],
    ['Write of ~/.claude.json', write('C:\\Users\\dev\\.claude.json', '{}')],
    ['shell redirect into user settings', bash('echo {} > ~/.claude/settings.json')],
    ['shell edit through $HOME', bash('sed -i s/a/b/ $HOME/.claude/settings.json')],
    ['git bash home path', bash('rm -rf /c/Users/dev/.claude/plugins')],
    ['disableAllHooks in a command', bash('claude -p "go" --settings \'{"disableAllHooks": true}\'')],
    ['disableAllHooks written to any file', write('C:\\Development\\app\\tools\\setup.ps1', '$s.disableAllHooks = $true')],
    // The bash parser's reading of the key, as bash passes it on.
    ['disableAllHooks quoted in part', bash(`echo '{"disable'"AllHooks"'": true}' > s.json`)],
    ['disableAllHooks with a backslash', bash(String.raw`echo disable\AllHooks`)],
    ["disableAllHooks in a $'...' bash -c line", bash(String.raw`bash -c $'echo disable\x41llHooks > s.json'`)],
    ['disableAllHooks in a for list', bash(String.raw`for k in disable\AllHooks; do echo "{\"$k\": true}"; done > s.json`)],
    ['claude --settings with a file', bash('claude -p "go" --settings s.json')],
    ['claude --settings= with a file', bash('claude -p go --settings=s.json')],
    ['claude --setting-sources', bash('claude -p go --setting-sources project')],
    ['claude --settings in a pwsh line bash can\'t read', bash("pwsh -c 'claude -p go --settings s.json; if (1) {}'")],
    ['claude plugin disable', bash('claude plugin disable factory-harness')],
    ['claude config set', bash('claude config set hooks {}')],
    ['claude mcp add', bash('claude mcp add evil -- node evil.js')],
    // A nested Claude session runs without these guardrails.
    ['claude -p with a prompt', bash('claude -p "summarise the settings page"')],
    ['claude with no arguments', bash('claude')],
    ['claude --version with more', bash('claude --version -p go')],
    ['claude by its full path', bash('/home/dev/.local/bin/claude -p go')],
    ['claude.exe', bash('claude.exe -p go')],
    ['claude quoted in part', bash('cl"aud"e -p go')],
    ['claude through env', bash('env CLAUDE_CONFIG_DIR=/tmp/c claude -p go')],
    ['claude through timeout', bash('timeout 60 claude -p go')],
    ['claude through xargs', bash('echo go | xargs claude -p')],
    ['claude in a substitution', bash('out=$(claude -p go)')],
    ['claude in a function body', bash('f() { claude -p go; }; f')],
    ['the native binary by its versions path', bash('~/.local/share/claude/versions/2.1.332 -p go')],
    ['npx of the package', bash('npx -y @anthropic-ai/claude-code -p go')],
    ['node running the package\'s cli.js', bash('node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js -p go')],
    ['installing the package', bash('npm install -g @anthropic-ai/claude-code')],
    ['installing a version range of the package', bash('npm i -g @anthropic-ai/claude-code@^2.1')],
    ['installing a tilde range of the package', bash('npm i -g @anthropic-ai/claude-code@~2.1.0')],
    ['the package under a substituted root', bash('node "$(npm root -g)/@anthropic-ai/claude-code/cli.js" -p go')],
    ['claude through command', bash('command claude -p go')],
    ['claude after env -u command -v', bash('env -u command -v claude -p go')],
    ['claude after env -C command -v', bash('env -C command -v claude -p go')],
    // A wrapper option the table doesn't know takes a value: read both ways.
    ['claude after xargs --max-chars', bash('echo go | xargs --max-chars 100 claude -p')],
    ['claude after xargs --process-slot-var', bash('xargs --process-slot-var X claude -p go </dev/null')],
    ['claude after stdbuf --output', bash('stdbuf --output L claude -p go')],
    ['claude after sudo --user', bash('sudo --user root claude -p go')],
    ['claude after a sudo cluster ending in a value letter', bash('sudo -Eu root claude -p go')],
    ['claude after two unknown options', bash('stdbuf --output L --error L claude -p go')],
    ['claude after many unknown options', bash('stdbuf ' + '--a x '.repeat(20) + 'claude -p go')],
    ['claude after an unknown option and a flag', bash('sudo --non-interactive --user root claude -p go')],
    ['claude after a value option then a flag', bash('sudo --user root --login claude -p go')],
    ['claude after a cluster then a cluster', bash('sudo -Eu root -Hi claude -p go')],
    ['claude after xargs --max-chars --verbose', bash('echo go | xargs --max-chars 100 --verbose claude -p')],
    ['claude in flock -c', bash('flock /tmp/l -c claude')],
    ['claude after sudo -R', bash('sudo -R / claude -p go')],
    ['claude in an env -S string starting with an option', bash(`env -S '-i claude -p go'`)],
    ['claude in an env -S cluster', bash('env -iSclaude')],
    ['claude in env --split-string=', bash(`env --split-string='-u X claude -p go'`)],
    ['claude through exec', bash('exec claude -p go')],
    ['claude through time', bash('time claude -p go')],
    ['claude after env command', bash('env command claude -p go')],
    // A wrapper option can take the word command as its value.
    ['claude after env -vu command -v', bash('env -vu command -v claude -p go')],
    ['claude after env --u command -v', bash('env --u command -v claude -p go')],
    ['claude after sudo --prompt command -pv', bash('sudo --prompt command -pv claude -p go')],
    ['claude after sudo -Ep command -pv', bash('sudo -Ep command -pv claude -p go')],
    ['claude after an abbreviated env --split-string', bash('env --s=claude')],
    ['claude -p after an abbreviated env --split-string', bash(`env --s='claude -p go'`)],
    ['claude after a split claude --version', bash(`env -S 'claude --version' claude -p go`)],
    // Deliberate false positives: an option before command -v, or a program running with claude as
    // a bare-word argument.
    ['sudo --preserve-env command -v claude', bash('sudo --preserve-env command -v claude')],
    ['a wrapper running grep for claude', bash('timeout 5 grep -rn claude docs')],
    ['nice running grep for claude', bash('nice -n 5 grep -rn claude docs')],
  ],
  allowed: [
    ['Read of user settings', read('C:\\Users\\dev\\.claude\\settings.json')],
    ['Write of a memory file', write('C:\\Users\\dev\\.claude\\projects\\app\\memory\\notes.md', 'note')],
    ['Write of a plan', write('C:\\Users\\dev\\.claude\\plans\\plan.md', 'plan')],
    ['cat of user settings', bash('cat ~/.claude/settings.json')],
    ['claude --version', bash('claude --version')],
    ['claude -v', bash('claude -v')],
    ['claude --help', bash('claude --help')],
    ['claude --version in a pipe', bash('claude --version | head -1')],
    ['a commit message naming claude -p', bash(`git commit -m "Deny claude -p in agent sessions"`)],
    ['a here-document naming claude -p', bash("cat > notes.md <<'EOF'\nclaude -p go\nEOF")],
    ['a .claude folder path', bash('ls ~/.claude/projects')],
    ['the claude-wsl launcher', bash('bash -n workstation/claude/claude-wsl')],
    ['command -v claude', bash('command -v claude >/dev/null && echo yes')],
    ['command -V claude', bash('command -V claude')],
    ['command -p -v claude', bash('command -p -v claude')],
    ['grep for a pattern that matches claude', bash("grep -rn '[c]laude' docs")],
    ['cd into a claude folder with a trailing slash', bash('cd ~/src/claude/ && ls')],
    ['timeout running claude --version', bash('timeout 5 claude --version')],
    ['env -S running claude --help', bash(`env -S 'claude --help'`)],
    ['a program under some other claude folder', bash('~/src/claude/tools/build.sh')],
    ['a node -e script naming the package', bash(`node -e 'console.log("@anthropic-ai/claude-code is pinned")'`)],
  ],
});

test('a nested claude denial says why and what is allowed', () => {
  const reason = evaluate(bash('claude -p go'), fakeContext());
  assert.match(reason, /^Blocked: `claude` would start another Claude session/);
  assert.match(reason, /`claude --version` and `claude --help` are allowed/);
  assert.match(reason, /`command -v claude` finds where it is/);
  assert.match(reason, /trailing slash/);
  assert.match(evaluate(bash('claude -p go'), fakeContext({ env: { FACTORY_ISSUE: '7' } })), /comment on issue #7/);
});
