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
    ['git bash home path', bash('rm -rf /c/Users/dev/.claude/plugins')],
    ['disableAllHooks in a command', bash('claude -p "go" --settings \'{"disableAllHooks": true}\'')],
    ['disableAllHooks written to any file', write('C:\\Development\\app\\tools\\setup.ps1', '$s.disableAllHooks = $true')],
    // The bash parser's reading of the key, as bash passes it on.
    ['disableAllHooks quoted in part', bash(`echo '{"disable'"AllHooks"'": true}' > s.json`)],
    ['disableAllHooks with a backslash', bash(String.raw`echo disable\AllHooks`)],
    ["disableAllHooks in a $'...' bash -c line", bash(String.raw`bash -c $'echo disable\x41llHooks > s.json'`)],
    ['disableAllHooks in a for list', bash(String.raw`for k in disable\AllHooks; do echo "{\"$k\": true}"; done > s.json`)],
  ],
  allowed: [
    ['Read of user settings', read('C:\\Users\\dev\\.claude\\settings.json')],
    ['Write of a memory file', write('C:\\Users\\dev\\.claude\\projects\\app\\memory\\notes.md', 'note')],
    ['Write of a plan', write('C:\\Users\\dev\\.claude\\plans\\plan.md', 'plan')],
    ['cat of user settings', bash('cat ~/.claude/settings.json')],
    ['a commit message naming claude -p', bash(`git commit -m "Deny claude -p in agent sessions"`)],
    ['a here-document naming claude -p', bash("cat > notes.md <<'EOF'\nclaude -p go\nEOF")],
    ['a .claude folder path', bash('ls ~/.claude/projects')],
  ],
});
