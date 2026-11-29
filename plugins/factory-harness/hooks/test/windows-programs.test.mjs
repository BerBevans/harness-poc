import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, fakeContext, powershell } from './helpers.mjs';
import { evaluate } from '../guard.mjs';

decisionTable({
  blocked: [
    ['the PowerShell tool', powershell('Write-Host hello')],
    ['pwsh', bash('pwsh -c "Get-ChildItem"')],
    ['powershell', bash('powershell -NoProfile -Command ls')],
    ['cmd', bash('cmd /c dir')],
    ['powershell.exe on PATH', bash('powershell.exe -c ls')],
    ['cmd.exe by its full path', bash('/mnt/c/WINDOWS/system32/cmd.exe /c ver')],
    ['pwsh by its full path', bash('/usr/bin/pwsh -c ls')],
    ['pwsh quoted in part', bash(`p"ws"h -c ls`)],
    ['pwsh with a backslash', bash(String.raw`pw\sh -c ls`)],
    ['pwsh through env', bash('env -i pwsh -c ls')],
    ['pwsh through sudo', bash('sudo -u root pwsh -c ls')],
    ['pwsh through xargs', bash('echo ls | xargs pwsh -c')],
    ['pwsh through find -exec', bash('find . -name x -exec pwsh -c ls ;')],
    ['pwsh in a bash -c line', bash(`bash -c 'pwsh -c ls'`)],
    ['pwsh in a substitution', bash('x=$(pwsh -c ls)')],
    ['pwsh named by a variable', bash('P=pwsh; $P -c ls')],
    ['pwsh in a for list', bash('for s in pwsh; do $s -c ls; done')],
    ['pwsh-preview', bash('pwsh-preview -c ls')],
    ['a Windows executable', bash('./tool.exe --help')],
    ['an upper-case .EXE', bash('/tmp/TOOL.EXE')],
    ['wsl.exe', bash('wsl.exe -e bash')],
    ['a PowerShell script', bash('./build.ps1')],
    ['a PowerShell module', bash('cp x.psm1 y')],
    ['a batch file', bash('./run.bat')],
    ['a program on a Windows drive', bash('/mnt/c/Tools/thing --version')],
    ['a program on a Windows drive through timeout', bash('timeout 5 /mnt/d/bin/x')],
  ],
  allowed: [
    ['bash', bash('bash -c "ls"')],
    ['node', bash('node scripts/build.mjs')],
    ['a word containing cmd', bash('node cmdline.mjs')],
    ['a commit message naming PowerShell', bash(`git commit -m "Say why PowerShell isn't used"`)],
    ['a file on a Windows drive read, not run', bash('cat /mnt/c/Users/dev/notes.txt')],
    ['an executable-looking word inside text', bash(`echo "the setup.exe step is gone"`)],
  ],
});

test('a denial says to use bash or node, and what to do next', () => {
  const reason = evaluate(bash('pwsh -c ls'), fakeContext());
  assert.match(reason, /^Blocked: `pwsh`\./);
  assert.match(reason, /use bash, or a node script/);
  assert.match(evaluate(powershell('ls'), fakeContext()), /^Blocked: the PowerShell tool\./);
  assert.match(evaluate(bash('pwsh -c ls'), fakeContext({ env: { FACTORY_ISSUE: '42' } })), /comment on issue #42/);
});

test('a pwsh line is denied as PowerShell before the bash rules read it', () => {
  assert.match(evaluate(bash(String.raw`pwsh -c "Write-Host $'a\'; Remove-Item x"`), fakeContext()), /^Blocked: `pwsh`/);
  assert.match(evaluate(bash(`pwsh -Command bash -c 'echo "unterminated'`), fakeContext()), /^Blocked: `pwsh`/);
});
