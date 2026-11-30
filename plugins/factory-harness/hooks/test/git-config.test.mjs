import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, edit, fakeContext, powershell, write } from './helpers.mjs';
import { evaluate } from '../guard.mjs';

decisionTable({
  blocked: [
    // cp's last argument may be a folder, so a git config file copied anywhere reads as a write of its name.
    ['a git config file copied out', bash('cp ~/.gitconfig /tmp/bak/')],
    ['a config file copied into .git', bash('cp /tmp/x/config .git/')],
    // A decoy -t (the value of -S) doesn't stop the last argument being read as a folder.
    ['a decoy -t, then a config file into .git', bash('cp -S -t foo /tmp/config .git')],
    ['the real -t between two decoys', bash('cp -S -t -t .git -S -t x /tmp/config')],
    // getopt permutes, so the destination can come before a trailing option and its value.
    ['a trailing -S value after the folder', bash('cp /tmp/config .git -S x')],
    ['a flag, then the folder, then a trailing -S value', bash('cp /tmp/config -v .git -S x')],
    ['a destination after --, starting with -', bash('cp /tmp/config -- -x/../.git')],
    // Under POSIXLY_CORRECT, options end at the first operand.
    ['a destination starting with - under POSIXLY_CORRECT', bash('POSIXLY_CORRECT=1 cp /tmp/config -x/../.git')],
    ['rm of the config after --, starting with -', bash('rm -- -x/../.git/config')],
    ['tee of the config under POSIXLY_CORRECT', bash('POSIXLY_CORRECT=1 tee x -d/../.git/config')],
    // Aliases on the command line.
    ['an alias with -c', bash("git -c alias.r='reset --hard' r")],
    ['a shell alias with -c', bash("git -c alias.x='!git push -f' x")],
    ['an alias with a mixed-case section', bash('git -c Alias.r=reset r --hard')],
    ['an alias with --config-env', bash('git --config-env alias.r=CMD r')],
    ['an alias with --config-env=', bash('git --config-env=alias.r=CMD r')],
    ['an alias after another global option', bash('git -C ../app -c alias.r=reset r --hard')],
    ['include.path with -c', bash('git -c include.path=/tmp/x.cfg r')],
    ['includeIf with -c', bash('git -c includeIf.gitdir:/.path=/tmp/x.cfg r')],
    // bash's own spellings of the key.
    ['an alias key with a backslash', bash(String.raw`git -c al\ias.r=reset r --hard`)],
    ["an alias key in $'...'", bash("git -c $'alias.r=reset' r --hard")],
    ["an alias key spelt with $'\\x61'", bash(String.raw`git -c $'\x61lias.r=reset' r --hard`)],
    // clone writes -c keys into the new repository's config.
    ['clone -c alias', bash('git clone -c alias.r=reset https://example.com/x.git d')],
    ['clone --config=alias', bash('git clone --config=alias.r=reset https://example.com/x.git d')],
    ['clone --conf alias', bash('git clone --conf alias.r=reset https://example.com/x.git d')],
    ['clone -qc alias', bash('git clone -qc alias.r=reset https://example.com/x.git d')],
    ['clone -calias attached', bash('git clone -calias.r=reset https://example.com/x.git d')],
    ['an alias with -c in PowerShell', powershell("git -c alias.r='reset --hard' r")],
    // git config naming an alias or include key, reads included.
    ['git config alias.x', bash("git config alias.r 'reset --hard'")],
    ['git config --global alias.x', bash("git config --global alias.r 'reset --hard'")],
    ['git config set alias.x', bash("git config set alias.r 'reset --hard'")],
    ['git config --add include.path', bash('git config --add include.path /tmp/x.cfg')],
    ['git config --get alias.x', bash('git config --get alias.r')],
    ['git config --get-regexp ^alias', bash("git config --get-regexp '^alias\\.'")],
    ['git config --edit', bash('git config --edit')],
    ['git config edit', bash('git config edit --local')],
    // The GIT_CONFIG variables, whatever the key.
    ['GIT_CONFIG_COUNT=0 before git', bash('GIT_CONFIG_COUNT=0 git status')],
    ['GIT_CONFIG_PARAMETERS before git', bash("GIT_CONFIG_PARAMETERS=\"'alias.r=reset --hard'\" git r")],
    ['GIT_CONFIG_KEY_0 before git', bash('GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fsmonitor GIT_CONFIG_VALUE_0=x git status')],
    ['GIT_CONFIG_GLOBAL before git', bash('GIT_CONFIG_GLOBAL=/tmp/x.cfg git r')],
    ['export GIT_CONFIG_COUNT', bash('export GIT_CONFIG_COUNT=0; git status')],
    ['unset GIT_CONFIG_COUNT', bash('unset GIT_CONFIG_COUNT && git status')],
    ['env -u GIT_CONFIG_COUNT', bash('env -u GIT_CONFIG_COUNT git status')],
    ['a lower-case spelling', bash('git_config_count=0 git status')],
    ['a name quoted in part', bash("env GIT''_CONFIG_COUNT=1 GIT''_CONFIG_KEY_0=alias.r GIT''_CONFIG_VALUE_0='reset --hard' git r")],
    ['a name with a backslash', bash(String.raw`export G\IT_CONFIG_COUNT=1; git status`)],
    ['a name attached to env -u', bash('env -uGIT_CONFIG_COUNT git status')],
    ['a name attached to env -S', bash(String.raw`env -SGIT_CONFIG_PARAMETERS=\'alias.r=reset\'\ git\ r`)],
    ['$env:GIT_CONFIG_COUNT in PowerShell', powershell('$env:GIT_CONFIG_COUNT = 0; git status')],
    ['Remove-Item Env:\\GIT_CONFIG_COUNT', powershell(String.raw`Remove-Item Env:\GIT_CONFIG_COUNT; git status`)],
    ['Remove-Item Env:GIT_CONFIG_COUNT', powershell('Remove-Item Env:GIT_CONFIG_COUNT; git status')],
    ['env -i', bash('env -i /usr/bin/git status')],
    ['env --ignore-environment', bash('env --ignore-environment PATH=/usr/bin git status')],
    ['env -', bash('env - PATH=/usr/bin git status')],
    ['env -vi cluster', bash('env -vi git status')],
    // git's config files: the repository's, the user's and the system's.
    ['Write .git/config', write('C:\\Development\\app\\.git\\config', '[alias]\n  r = reset --hard\n')],
    ['Edit .git/config', edit('.git/config', '[core]', '[alias]\n  r = reset --hard\n[core]')],
    ['Write a worktree config', write('C:\\Development\\app\\.git\\worktrees\\x\\config.worktree')],
    ['append to .git/config', bash("printf '[alias]\\n r = reset --hard\\n' >> .git/config")],
    ['sed -i on .git/config', bash("sed -i 's/x/y/' .git/config")],
    ['copy over .git/config', bash('cp /tmp/x.cfg .git/config')],
    ['append to .git/config quoted in part', bash('echo x >> ".git/con"fig')],
    ['>& to .git/config', bash('echo x >& .git/config')],
    ['>| to .git/config', bash('echo x >| .git/config')],
    ['a group appended to .git/config', bash('{ echo "[alias]"; echo " r = reset --hard"; } >> .git/config')],
    ['a loop written to .git/config', bash('for k in a b; do echo "$k"; done > .git/config')],
    ['append to .git/config with a backslash', bash(String.raw`printf '[alias]\n\tr = reset --hard\n' >> .git/con\fig; git r`)],
    ['tee to .git/config with a backslash', bash(String.raw`tee -a .git/con\fig < x.cfg`)],
    ['append to ~/.gitconfig', bash('echo x >> ~/.gitconfig')],
    ['Write the XDG git config', write('C:\\Users\\dev\\.config\\git\\config', '[alias]\n  r = reset --hard\n')],
    ['tee into /etc/gitconfig', bash('sudo tee -a /etc/gitconfig < x.cfg')],
  ],
  allowed: [
    ['-c with a harmless key', bash('git -c user.name=agent commit -m "Add task"')],
    ['--config-env with a harmless key', bash('git --config-env user.name=NAME status')],
    ['git config user.name', bash('git config user.name agent')],
    ['git config --get a harmless key', bash('git config --get remote.origin.url')],
    ['a file named git_config', bash('cat src/git_config.cs')],
    ['a longer name that contains GIT_CONFIG', bash('echo $MY_GIT_CONFIG_DIR')],
    ['env with an assignment', bash('env DOTNET_CLI_TELEMETRY_OPTOUT=1 dotnet build')],
    ['env with a command option -i', bash('env NAME=x sed -i s/a/b/ notes.txt')],
    ['read .git/config', bash('cat .git/config')],
    ['clone a repository', bash('git clone -b main --depth 1 https://example.com/x.git d')],
    ['clone with a harmless -c', bash('git clone -c core.autocrlf=false https://example.com/x.git d')],
    ['env --ignore-signal is not --ignore-environment', bash('env --ignore-signal=PIPE dotnet test')],
    ['Write a file named config elsewhere', write('C:\\Development\\app\\src\\config')],
  ],
});

test('an alias denial says to run the command itself', () => {
  assert.match(evaluate(bash("git -c alias.r='reset --hard' r"), fakeContext()), /Run the git command itself/);
});

test('a GIT_CONFIG denial names the variable', () => {
  assert.match(evaluate(bash('GIT_CONFIG_COUNT=0 git status'), fakeContext()), /GIT_CONFIG_COUNT changes git's settings/);
});
