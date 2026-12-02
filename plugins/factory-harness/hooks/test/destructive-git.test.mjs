import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, fakeContext, powershell } from './helpers.mjs';
import { evaluate } from '../guard.mjs';

decisionTable({
  blocked: [
    ['push --force', bash('git push --force origin feature/42')],
    ['push -f', bash('git push -f')],
    ['reset --hard in a script -c line', bash("script -qc 'git reset --hard' /dev/null")],
    ['push --force in a watch line', bash("watch -n 60 'git push --force'")],
    ['push -f in a flock -c line', bash("flock /tmp/x.lock -c 'git push -f'")],
    ['push -f in a su --command line', bash("su ci --command 'git push -f'")],
    ['push --force after su -c -e', bash("su root -c -e 'git push --force'")],
    ['push -fu cluster', bash('git push -fu origin feature/42')],
    ['push --force-with-lease', bash('git push --force-with-lease origin feature/42')],
    ['push + refspec', bash('git push origin +feature/42')],
    ['push to main', bash('git push origin main')],
    ['push HEAD:main', bash('git push origin HEAD:main')],
    ['push to refs/heads/master', bash('git push origin feature:refs/heads/master')],
    ['push --all', bash('git push --all origin')],
    ['push --mirror', bash('git push --mirror')],
    ['push --delete', bash('git push origin --delete feature/42')],
    ['push empty-source refspec', bash('git push origin :feature/42')],
    ['push after global options', bash('git -C ../app push -f')],
    ['push after --attr-source and its value', bash('git --attr-source x push -f')],
    ['push after --shallow-file and its value', bash('git --shallow-file x push -f')],
    ['push after --super-prefix and its value', bash('git --super-prefix x push -f')],
    // A quoted part inside a word is still one word, so the value's space doesn't end it.
    ['push after a -c value quoted mid-word', bash("git -c user.name='a b' push -f origin feature/42")],
    ['reset --hard after a -c value quoted mid-word', bash('git -c user.name="a b" reset --hard')],
    ['reset --hard after an escaped quote', bash(String.raw`x=\' git reset --hard 'HEAD'`)],
    // An apostrophe in a here-document's prose must not hide the command after it.
    ['push -f after a here-document with an apostrophe',
      bash("git commit -F - <<'EOF'\nFix the docs' examples\nEOF\ngit push -f origin feature/42 && echo 'done'")],
    // The bash parser's reading: the here-document is data, so the push after it is seen even
    // when the prose names git first (the regex reading checks only the first git per segment).
    ['push -f after a here-document whose prose names git',
      bash("git commit -F - <<'EOF'\nFix the docs' git examples\nEOF\ngit push -f origin feature/42 && echo 'done'")],
    ['push to main after a here-document whose prose names git',
      bash("cat >> log.md <<'EOF'\nThe twin's git note\nEOF\ngit add log.md && git commit -qm x && git push -q origin main")],
    ['reset --hard in bash -c after an apostrophe', bash(`bash -c "echo it's; git reset --hard"`)],
    // bash reads re\set as reset, and $'...' as its body with the escapes decoded.
    ['a backslash inside the subcommand', bash(String.raw`git re\set --hard`)],
    ['a backslash inside the program name', bash(String.raw`g\it reset --hard`)],
    ["a $'...' subcommand", bash(String.raw`git $'re\x73et' --hard`)],
    // Fail closed: after a global option the guard doesn't know, the subcommand can't be told.
    ['push after an unknown global option', bash('git --future-opt x push -f')],
    ['an unknown global option before a harmless subcommand', bash('git --future-opt x status')],
    ['an abbreviated global option (git rejects it)', bash('git --no-pag log -1')],
    ['-C with an attached value (git rejects it)', bash('git -Cdir status')],
    ['an unknown global option in PowerShell', powershell('git --future-opt x push -f')],
    // Deliberate false positive: the word git is checked wherever it appears.
    ['the word git followed by another program\'s option', bash('grep -rn git --include=*.yml .')],
    ['reset --hard', bash('git reset --hard HEAD~1')],
    ['clean -fd', bash('git clean -fd')],
    ['clean -xdf', bash('git clean -xdf')],
    ['checkout .', bash('git checkout .')],
    ['checkout -- .', bash('git checkout -- .')],
    ['restore .', bash('git restore .')],
    ['restore --staged --worktree .', bash('git restore --staged --worktree .')],
    ['branch -D', bash('git branch -D feature/41')],
    ['filter-branch', bash('git filter-branch --tree-filter "rm secrets" HEAD')],
    ['chained after add', bash('git add . && git push origin main')],
    ['PowerShell push to main', powershell('git push origin main; Write-Host done')],
    ['gh pr merge', bash('gh pr merge 42 --squash')],
    // --output writes any file, as an option the redirect checks don't see.
    ['log --output= over the git config', bash('git log -1 --format=%B --output=.git/config')],
    ['diff --output with a separate value', bash('git diff --output out.txt')],
    ['show --output after a global option', bash('git -C repo show --output=/tmp/x HEAD')],
    ['--output in bash -c', bash(`bash -c 'git log --output=x'`)],
    ['--output in PowerShell', powershell('git log --output=x')],
  ],
  allowed: [
    ['commit after a -c value quoted mid-word', bash("git -c user.name='Jane Doe' commit -m 'Add task'")],
    ['push a feature branch', bash('git push -u origin feature/42-add-task')],
    ['bare push from a feature branch', bash('git push')],
    ['reset --soft', bash('git reset --soft HEAD~1')],
    ['clean dry run', bash('git clean -n')],
    ['checkout a branch', bash('git checkout main')],
    ['checkout one file', bash('git checkout -- src/Tasks/TaskService.cs')],
    ['restore --staged .', bash('git restore --staged .')],
    ['branch -d', bash('git branch -d feature/41')],
    ['gh pr create', bash('gh pr create --fill')],
    ['commit mentioning a force push', bash('git commit -m "Explain why we never push --force"')],
    ['flag-only global options', bash('git --no-pager -P --no-optional-locks --literal-pathspecs log -1')],
    ['global options newer than local git', bash('git --no-advice --no-lazy-fetch status')],
    ['attached global option values', bash('git --attr-source=HEAD --namespace=x --work-tree=. log -1')],
    ['a value-taking global option with its value', bash('git --attr-source HEAD log -1')],
    ['--version before a subcommand (git runs version)', bash('git --version push -f')],
    ['--help before a subcommand (git runs help)', bash('git --help reset --hard')],
    ['another program\'s options before the word git', bash('grep -rn --include=*.yml git .')],
    ['log redirected into a file', bash('git log -1 --format=%B > notes.txt')],
    ['an --output-indicator option', bash('git diff --output-indicator-new=+')],
  ],
});

test('a bare push while on main is blocked', () => {
  assert.ok(evaluate(bash('git push'), fakeContext({ branch: 'main' })));
});

test('pushing HEAD while on main is blocked', () => {
  assert.ok(evaluate(bash('git push origin HEAD'), fakeContext({ branch: 'main' })));
});
