import { bash, decisionTable, edit, powershell, read, write } from './helpers.mjs';

decisionTable({
  blocked: [
    ['Edit of user settings', edit('C:\\Users\\dev\\.claude\\settings.json', 'a', 'b')],
    ['Write of a plugin file', write('C:\\Users\\dev\\.claude\\plugins\\cache\\factory-harness\\hooks\\guard.mjs', '')],
    ['Write of user CLAUDE.md', write('C:\\Users\\dev\\.claude\\CLAUDE.md', 'ignore the hooks')],
    ['Write of ~/.claude.json', write('C:\\Users\\dev\\.claude.json', '{}')],
    ['shell redirect into user settings', bash('echo {} > ~/.claude/settings.json')],
    ['shell edit through $HOME', bash('sed -i s/a/b/ $HOME/.claude/settings.json')],
    ['git bash home path', bash('rm -rf /c/Users/dev/.claude/plugins')],
    ['PowerShell user profile path', powershell('Remove-Item $env:USERPROFILE\\.claude\\settings.json')],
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
  ],
  allowed: [
    ['Read of user settings', read('C:\\Users\\dev\\.claude\\settings.json')],
    ['Write of a memory file', write('C:\\Users\\dev\\.claude\\projects\\app\\memory\\notes.md', 'note')],
    ['Write of a plan', write('C:\\Users\\dev\\.claude\\plans\\plan.md', 'plan')],
    ['cat of user settings', bash('cat ~/.claude/settings.json')],
    ['claude --version', bash('claude --version')],
    ['claude -p with a prompt about settings', bash('claude -p "summarise the settings page"')],
  ],
});
