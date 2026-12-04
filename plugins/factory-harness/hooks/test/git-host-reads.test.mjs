import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, fakeContext } from './helpers.mjs';
import { evaluate } from '../guard.mjs';

// The container setting marks a factory run. FACTORY_ISSUE is left out of the table's context, so the shared
// helper's check of the local next step holds; the last test checks the denial with the issue set.
const factoryRun = fakeContext({ env: { FACTORY_DOTNET: 'container' } });

decisionTable({
  context: factoryRun,
  blocked: [
    ['commit -F with a host path', bash('git commit -F /home/runner/.config/x')],
    ['commit -F reading stdin from a redirect', bash('git commit -F - < /home/runner/secret')],
    ['commit -F with the value attached', bash('git commit -F/etc/hostname')],
    ['commit -F inside a cluster', bash('git commit -aF msg.txt')],
    ['commit -t, the template', bash('git commit -t /etc/hostname')],
    ['commit --file=', bash('git commit --file=msg.txt')],
    ['commit --file with a separate value', bash('git commit --file msg.txt')],
    ['commit --template=', bash('git commit --template=/etc/hostname')],
    ['an abbreviation git accepts', bash('git commit --fil=msg.txt')],
    ['a template abbreviation', bash('git commit --templ x')],
    ['add --pathspec-from-file', bash('git add --pathspec-from-file=/etc/passwd')],
    ['rm --pathspec-from-file reading stdin', bash('git rm --pathspec-from-file=- < /etc/passwd')],
    ['checkout --pathspec-from-file', bash('git checkout --pathspec-from-file=x HEAD -- a')],
    ['log --stdin from a redirect', bash('git log --stdin < /etc/passwd')],
    ['a reading option after global options', bash('git -C . commit -F x')],
    ['a reading option in bash -c', bash(`bash -c 'git commit -F /etc/hostname'`)],
    ['the second git in a line', bash('git add a && git commit -F x')],
    ['-F after a -- that --trailer took as its value', bash('git commit --trailer -- -F /home/runner/secret')],
    ['-F after a -- that -m took as its value', bash('git commit -m -- -F x')],
    ['an abbreviation of --stdin on show', bash('git show --std < /etc/passwd')],
    ['a reading option bash reads past a backslash', bash('git com\\mit -F x')],
    ['-F after a message value', bash('git commit -m "Add" -F x')],
    ['-F after a -- an abbreviated --trailer took', bash('git commit --trail -- -F x')],
    ['-F after a -- an abbreviated --message took', bash('git commit --mess -- -F x')],
    ['--pathspec-from-file after a -- a checkout cluster took', bash('git checkout -qb -- --pathspec-from-file=x')],
    ['a path after -- that looks like a reading option, on add', bash('git add -- --file')],
    ['--pathspec-from-file after a -- stash -m took', bash('git stash push -m -- --pathspec-from-file=x')],
    ['--file after a -- tag -m took', bash('git tag -a v1 -m -- --file=x')],
    ['--stdin after a -- log -L took', bash('git log -L -- --stdin')],
    ['--stdin after a -- show --decorate-refs took', bash('git show --decorate-refs -- --stdin')],
  ],
  allowed: [
    ['commit -m', bash('git commit -m "Add the house"')],
    ['commit -m with paragraphs', bash('git commit -m "Add the house" -m "It is stored."')],
    ['commit -m with a value starting with F or t', bash('git commit -mFix -m"tidy"')],
    ['commit -am', bash('git commit -am "Add the house"')],
    ['a cluster whose value holds F', bash('git commit -amFix')],
    ['commit --fixup, not a prefix of --file', bash('git commit --fixup=HEAD')],
    ['log -F, fixed strings, not a commit option', bash('git log -F --grep=x')],
    ['diff --stat, not a prefix of --stdin', bash('git diff --stat')],
    ['a bulleted body in a second -m', bash('git commit -m "Add the house" -m "- Add the template"')],
    ['a bulleted body in --message', bash('git commit --message "- Fix the file"')],
    ['a bulleted body after -am', bash('git commit -am "- tidy the template"')],
    ['a message that is a reading option', bash('git commit -m --file')],
    ['diff stops reading options at the first --', bash('git diff -- --stdin')],
    ['restoring a file from a commit', bash('git checkout abc123 -- src/Migrations/AppModelSnapshot.cs')],
    ['removing the progress note', bash('git rm .factory/progress.md')],
    ['committing named paths after --', bash('git commit -m "Add" -- src/x.cs')],
  ],
});

test('outside a factory run, people keep commit -F and the other reading options', () => {
  for (const command of ['git commit -F /tmp/claude/msg.txt', 'git add --pathspec-from-file=list.txt', 'git log --stdin < revs']) {
    assert.equal(evaluate(bash(command), fakeContext()), null, command);
  }
});

test('the denial names the option and says to use -m', () => {
  const reason = evaluate(bash('git commit -F /etc/hostname'), fakeContext({ env: { FACTORY_DOTNET: 'container', FACTORY_ISSUE: '35' } }));
  assert.match(reason, /git's "-F" reads a file into git that the guard can't check; the implementer commits with -m and names paths as arguments\. .*comment on issue #35/);
});
