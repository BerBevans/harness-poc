# Harness hooks

The `factory-harness` plugin's hooks give agents fast feedback when they reach for something the factory doesn't allow. They are not the enforcement. Every rule has a server-side backstop in CI, branch protection or CODEOWNERS, as the decisions doc requires.

## What runs, and when

| Hook | Event | If the hook itself fails |
| --- | --- | --- |
| `guard.mjs` | PreToolUse on Bash, PowerShell, Read, Edit, Write, NotebookEdit, Grep and Glob | Blocks (fails closed, and `onFailure: block` covers a missing `node`) |
| `format-on-commit.mjs` | PreToolUse on Bash and PowerShell; acts only on `git commit` | Allows; the build's IDE0055 and code-style rules are the gate. In factory runs it formats in the build container |
| `verify-before-stop.mjs` | Stop | Allows; CI catches a red build, and blocking could trap the session. In factory runs, a build that can't run in its container is a failed check |

The guard runs seven rules in order and denies on the first match:

- **windows-programs:** the PowerShell tool, and in bash any word naming `pwsh`, `powershell` or `cmd` (with or without `.exe`), a Windows executable, or a PowerShell or batch script (`.ps1`, `.psm1`, `.bat`, `.cmd`), and any program run from a Windows drive (`/mnt/c/...`). Nothing here uses them, and they are what the bash parser can't read. Bash is read by the parser alone for this rule, so a mention in a search pattern or a path is blocked too, and a here-document's text isn't. A name check can be got round (WSL interop runs a Windows program under any name), so the sandbox, which stops a Windows program starting at all, and the factory roles' allow lists are the controls.
- **claude-config:** writes under `~/.claude` (except session data in `projects/`, `plans/` and `todos/`) or to `~/.claude.json`, any mention of `disableAllHooks`, `claude plugin|config|mcp`, and `claude --settings` or `--setting-sources` (a settings file can switch hooks off where no rule reads it). It also denies starting another Claude session, which would run without these guardrails (one started without `--plugin-dir` loads no guard): `claude` where a command runs, full paths and nested shells included, the native install's `claude/versions/<n>` binary, and the `@anthropic-ai/claude-code` package named as a word (`npx`, `npm install`, `node .../cli.js`). Behind a listed wrapper (`env`, `sudo`, `doas`, `xargs`, `stdbuf`, `nice`, `timeout`, `nohup`, `setsid`, `flock`, `time`, `exec`, `command`) which word runs depends on which options take a value, so there any later word naming `claude` counts, including one inside an `env -S` string; a wrapper running another program with `claude` as an argument (`timeout 5 grep claude`) is denied on purpose. Behind any other program, a later word naming `claude` counts too (below), so `grep -rn claude docs`, `which claude` and `cd ~/src/claude` are denied on purpose; the message suggests the pattern `[c]laude`, a trailing slash on the folder, or `command -v claude`. A lone `--version` or `--help` is allowed, and so is `command -v claude` with no wrapper option before it. A name known only when the command runs (`C=claude; $C`, `$(which claude)`) and a string run by a program other than the string runners below (`tmux new '...'`) aren't read; those are known limits. Claude Code applies settings changes mid-session, so this protects the hooks themselves.
- **guardrail-files:** changes to the guardrail files listed in the decisions doc, by file tool or by a shell command that writes to them, plus `dotnet new` templates that create them, `dotnet add package` and `dotnet tool install`. In an architecture session, which the owner starts with `FACTORY_ARCHITECTURE_SESSION=1`, the rule lets `*.ArchitectureTests` folders through and still blocks every other guardrail, including guardrail files inside those folders. A factory run (`FACTORY_ISSUE` set) never gets the exemption, and the CI path check ignores the variable.
- **secrets:** any access, reads included, to `.env` files, keys and certificates, `~/.ssh`, `~/.aws`, `~/.azure`, `~/.config/gh`, .NET user secrets, git credentials, `/proc`, `/dev/fd`, any `environ` file and the runner's `_github_workflow` folder (the event payload, with every comment on the issue), wherever a command names them (after a name and `=`, as in `--env-file=.env`, or an `@`, as in `curl -d @.env`), plus `gh auth token`, `dotnet user-secrets`, `git --no-index` (it reads files outside the repo), commands that print the whole environment (`printenv`, `env` with nothing to run, `export -p`, `set`, `declare -x`, `ps e`, PowerShell's `env:` drive and `[Environment]::GetEnvironmentVariables()`, by full path or behind a wrapper such as `sudo`) and any mention of the Claude token, `GITHUB_EVENT_PATH` or the Actions token variables.
- **suppressions:** new suppressions in C# and new weakening properties in project files. Those rules read only `.csproj`, `.props` and `.targets` files, so an `<Import>` of a file with any other name is blocked too. The lines each rule matches are compared, whole and with whitespace normalised, between added and removed text: moving an existing line is allowed, but widening one or swapping it for another isn't, and nor is removing a `#pragma warning restore` or `#nullable restore`. Moving a suppression so it covers more isn't caught. A name or `<auto-generated>` header that makes Roslyn skip a file is dealt with in the product's `.editorconfig` (`generated_code = false`), not here. Files named like generated code are scanned too, since the agent picks the name; the only allowances are EF Core's exact `#pragma warning disable 612, 618` and `#nullable disable` lines in a migration designer file or model snapshot. The migration's own file gets `#nullable disable` too; the implementer deletes it there and adds the null guards, so that file is scanned like any other. The rule lists are exported for CI's suppression scan.
- **destructive-git:** force pushes, pushes to `main` or `master`, deleting remote branches, `reset --hard`, `clean -f`, `checkout .`, `restore .`, `branch -D`, history rewriting, `gh pr merge` and git's `--output` option on any subcommand, which writes a file the other rules can't see (`git log --format=%B --output=.git/config` would plant a config). It also denies a git global option (before the subcommand) that isn't on its list, since after one the subcommand can't be told; git rejects unknown global options anyway, and the list matches the workstation guard's, which CI checks against the real git. `-h`, `--help`, `-v` and `--version` end option parsing, because git then runs `help` or `version`. The word git is checked wherever it appears in a command, so `grep -rn git --include=*.yml .` is denied too; put the other program's options before the word git.
- **git-host-reads:** in a factory run only (`FACTORY_DOTNET=container`), git's options that read a file into git: `--file`, `--template`, `--pathspec-from-file` and `--stdin` on any subcommand, abbreviations included, and `commit -F` and `-t` (clusters such as `-aF` included, `-F -` with a redirect too). Option values are skipped, so a message such as `-m "- Add the template"` passes and a `--` ends the check only for diff and rev-list, which git cuts there before reading any option; elsewhere, log and show included, an option can take it as its value (`--trail --`, `stash push -m --`, `log -L --`). What they read could reach a pushed commit, or the agent's context through git's error messages. The path isn't checked, since code built in the container can plant a symlink in the worktree. Local sessions keep them, for commit messages written to a scratch file. `git diff --no-index` is the secrets rule's.
- **factory-background:** in a factory run only, anything that keeps running after its tool call returns or alongside it: the Bash tool's background option (any value but absent or false), and in a command a background `&`, `coproc` and process substitution (`<(...)`, `>(...)`), at any depth and in `bash -c` lines. `&&`, `|&` and redirections such as `2>&1` and `&>` pass. Code built in the container can plant a symlink while it runs, and the wrapper removes links only once the container is done, so the agent reads only while nothing of its code runs. run-agent also sets `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, which takes the option off the Bash tool; this rule is what fails loudly if that stops working. Local sessions keep both.
- **The sweep before every call:** in a factory run, before any rule reads the call, the guard removes every `factory-dotnet-` build container and walks the worktree for symbolic links and nested repos, as the build wrapper does after each run. A wrapper killed before its clean-up (a Bash timeout, say) skips it, and a container whose code ignores SIGTERM then keeps writing while the agent reads. Anything it removes blocks the call, naming it, and so does a docker that can't list or remove containers, or no `CLAUDE_PROJECT_DIR`. Docker and the walk take tens of milliseconds (about 40 ms over 20,000 files), so it runs every time rather than on a marker the agent could delete. On a `git commit` the format hook builds beside the guard in a container named apart (`factory-dotnet-format-hook-`), which is kept; any other is removed. Its budget ends it before the hook's own timeout, so it can't outlive the call. The Stop hook runs the same sweep before its host git calls, and blocks the stop on anything it removed. The guard hook's timeout is 20 seconds, which a test keeps above two docker calls, the guard's own git call and the walk. run-agent also sets the Bash tool's timeouts past the wrapper's 30 minutes, so a long build isn't cut off.
- **git-config:** the ways an agent could change git's settings for itself. An alias hides which subcommand runs from destructive-git, and a `!` alias runs any shell command, so the rule denies an `alias.*`, `include.*` or `includeIf.*` key (any case; includes load a file that can hold aliases) given to `-c`, `--config-env` or `git clone -c`, or named anywhere in a `git config` call (reads included, and a value as well as a key, so `git config user.name Alias` is denied too), plus `git config --edit`. It denies any mention of a `GIT_CONFIG` variable (setting, exporting, unsetting or reading it, whatever the key) and `env -i`, since a factory run sets git's settings through those variables. It also denies writes to git's config files by file tool or shell command: the repository's (`.git/config`, `config.worktree`), `~/.gitconfig`, `~/.config/git/config` and `/etc/gitconfig`. git words are also read as bash reads them, so `re\set` and `$'...'` spellings count. Workstation tests check the command-line and environment alias routes against the real git.

The rules see through the usual indirect spellings. A path has `~` and its spellings expanded and `.`, `..` and `//` collapsed. A path that already exists, or a link whose target doesn't yet, is also checked where its symlinks lead (mapped back to `~` or `~/.claude` when they lead to those folders' real locations). A word is its quoted and unquoted parts run together, as in bash, so `-c user.name='a b'` is one word; an escaped quote (`\'`, or `` `' `` in PowerShell) is an ordinary character. Each part is also read the older way, where a quote counts only at the start of a word, because an apostrophe in prose (a here-document body) would otherwise swallow the words after it. A command line is split on `;`, `|`, `&`, `&&`, `||` and newlines outside quotes. Subshell and group brackets are stripped, `$(...)`, `<(...)`, `>(...)` and backtick bodies count as commands, and `bash`, `sh`, `pwsh` and the like are followed with `-c` in any option cluster (`-lc`), `-Command` or `/c`, up to four deep. Deeper nesting fails closed. The bash split reads `$'...'` strings, `\'` inside them included; a PowerShell command, or a line a bash command gives to `pwsh` or `cmd`, with such a string in it is denied, since only the text rules read those. `ln` counts its source as written, since a link is a way to write the file later.

The plugin is moving onto the workstation guard's bash parser (`lib/shell-parse.mjs`, a byte-identical copy) one rule at a time. So far the rules' program lookups (git, gh, dotnet, env, claude) and the paths a command writes (every rule that checks write targets) also use the parser's reading of the command: every simple command at any depth, with here-document bodies as data and `bash -c` strings followed, as bash itself would read them. So are the strings that string runners give a shell: the `-c` or `--command` value of `su`, `runuser`, `script` and `flock` (`--session-command` too; any unique prefix of the long name, after the user or the lock file, or the rest of a cluster as in `su -lc`); every word of `su` and `runuser` (they give the words after the user to the shell, whose own options then decide which word runs, so `su root -c -- '...'` runs the last word; the user name and option values read as one-word commands; `runuser -u user -- cmd` runs cmd without a shell, which the later-word reading covers); and the words `watch` joins after its options (with `-x` too). A runner counts where a command runs or as a later word behind a program that isn't a listed wrapper (below). Write targets include every redirection that writes a file (`>|`, `&>`, `&>>`, `<>` and `>&file` too), the folder `cp`, `install`, `mv` and `ln` write into, named by `-t` or `--target-directory` (any unique prefix, attached or the next word, or the rest of a cluster as in `-vtDIR`) and the last argument too, and any word just before an option, since getopt lets the destination come before trailing options (`cp x .git -S y` copies into `.git`), and every word after `--` (`cp x -- -d/../.git`) or, read as `POSIXLY_CORRECT` would, from the first operand on (`cp x -d/../.git`), with each source under its own name in each (no word is skipped as an option value, since `cp -S -t -t dir x` sets the suffix to `-t`; more than 8 folders a command could copy into fail closed) (`cp /tmp/x/.editorconfig .` writes `./.editorconfig`; the hook doesn't look at the disk, so the last argument is read both as a file and as a folder, and a guarded file copied anywhere, `cp global.json /tmp/x`, reads as a write of that name, deliberately, as does a git config file for the git-config rule), and the command behind a wrapper is checked as well as the wrapper (`command`, `env`, `exec`, `nice`, `nohup`, `time`, `timeout`, `stdbuf`, `setsid`, `sudo`, `doas`, `xargs`, `flock`, with their options; the workstation guard's list). The other programs that name what they write as operands (`rm`, `tee`, `touch`, `sed -i`, `git rm` and `git checkout`, and the rest) are read the same two ways: every word after `--` (`rm -- -x/../<guarded path>`) (git's `--end-of-options` too) and, read as `POSIXLY_CORRECT` would, every word from the first operand on, with a lone `-` an operand in both. env's options are read as GNU getopt reads them: `-u` and `-C` take the rest of a cluster (`-uS` unsets `S`), a long option may be any unique prefix (`--un`, `--s=`), and `-S`'s words go in front of the words after it, as env runs them (`env -S 'rm -f' x` runs `rm -f x`). The `-S` string is split by env's own rules, escapes included (`\_` separates words, `\c` ends the string); a `${NAME}` in it is expanded by env when it runs, so it isn't read. Many more programs run the command after their own options (`ionice`, `taskset`, `chroot`, `strace`, `find -exec`, `parallel`, `watch`, and an open list besides), so in the parser's reading, behind any program that isn't a listed wrapper, a later word, bare or a full path (`/bin/rm`, `~/.local/bin/claude`, claude's `versions/<n>` binary; not a relative path), naming a program that writes files (`rm`, `cp`, `mv`, `ln`, `tee`, `touch`, `install`, `sed`, `perl`, `dd`, `git` and the like), `printenv`, `env` before an option or an assignment (followed as a wrapper, its first and last, with every `-S` string after it read too), or `claude` counts as a command as well. That fails closed: `grep -rn rm <guarded path>` is denied, deliberately. Left out: `ps` (`docker ps --filter name=x` would read as `ps e`), a bare `env` with nothing after it (`rm -rf env` names a folder, though `ionice env` prints the environment), and `find`'s own `-delete` or an `-exec` whose paths are `{}`. Each `find -exec` section (ending at `;` or `{} +`) is read on its own as well as with the words after it, so `-exec cp x <guarded path> ';'` counts. The text readings don't do this, since they see a here-document's prose as words. The workstation guard finds git behind these programs its own way, so the two guards' readings differ here. The text scans (secret paths and variables, printing the environment, the `GIT_CONFIG` variables, `disableAllHooks`, and suppression lines a command writes: those read only each command's own words, one line per command with the words joined, so a pragma split across `echo` arguments counts, and with the backslash escapes `printf` and `echo -e` decode) also read its words, assignments and redirection targets, and the words it reads outside any command (`for` and `case` lists, `[[ ]]`, array values), so bash's own spellings (`print\env`, `.e\nv`, a key quoted in part, a `$'...'` line given to `bash -c`) are caught. It is added alongside the text reading, so it can only block more, and it is tried on PowerShell commands too. A Bash command the parser can't read, including a `bash -c` or string runner's line inside one, is denied with a hint to write it out plainly; PowerShell, and lines given to `pwsh` or `cmd`, are left to the text rules. A Bash or PowerShell command over 32 KB is denied before any rule reads it, with a hint to put the script in a file: the hook has a 10-second timeout that blocks the call, and the cap keeps the guard well inside it (the slowest 32 KB shapes tested, paths resolved on disk, take up to about 2 seconds locally, somewhat more on a CI runner; a `cp`, `install`, `mv` or `ln` naming more than 8 folders it could copy into, and a command writing more than 16,384 distinct paths to check in all, are denied; a command chaining more than 32 `env -S` strings is denied, since each one copies the words after it; the longest command seen in real sessions is about 10 KB).

Apart from that, this is still pattern matching, not a shell parser, and some things get through: a symlink created and used in one command, a `cd` earlier in the line (paths resolve against the session's folder), variables, `eval`, a command piped into a shell or fed to one as a here-document (`bash <<EOF`), a script file run with `bash x.sh` or `source`, a Windows program copied under another name, named at runtime or spelt with an expansion, brace list or glob (`${x:-pwsh}`, `{pw,}sh`, `pws?`), a Claude session started the same ways, in a string run by a program that isn't a string runner (`tmux new 'claude -p go'`), or from a copy of the binary under another name, paths `xargs` reads from stdin (`git ls-files | xargs rm`), git config read from a file the rule doesn't see (`HOME` or `XDG_CONFIG_HOME` pointed at a crafted folder, `--git-dir` or `GIT_DIR` pointed at a bare repository the agent made, or config written by code the agent runs), `--exec-path=dir` running a `git-<name>` program from a folder the agent controls, git's settings dropped without naming them (`unset ${!GIT_C@}`, `exec -c`, `sudo`'s environment reset), and config keys whose values are commands (`core.editor`, `diff.external`, `core.sshCommand`, `filter.*.clean`), which `git config` can still set. CI's checks are the backstop.

Every denial ends with what to do instead. With `FACTORY_ISSUE` set by the workflow, that is: comment on the issue and write `.factory/progress.md`. Without it: stop and explain to the user.

## The Stop hook

1. Allow if `stop_hook_active` is set, so it never refuses twice in a row.
2. Allow without building if the worktree is still the commit the run started from, apart from files under `.factory/`: the agent changed nothing, and CI checks that commit. The start is `FACTORY_START_SHA` when the caller gives one, else the base commit (`FACTORY_BASE_SHA`). A spec round never builds, and nor does a review, which starts from a PR's merge commit while its base is the first parent.
3. Allow if there is no solution at the repo root. Block if there is more than one, so an added decoy can't choose what gets checked (`App.slnx` beside `App.sln` is fine: the `.slnx` wins). This applies to local sessions too, and the format hook stops formatting in such a repo.
4. Allow without building if the working tree matches the last green run. The fingerprint covers `HEAD`, the uncommitted diff and untracked files, and is stored under `${CLAUDE_PLUGIN_DATA}`.
5. Build with warnings as errors, then run the `*.UnitTests` and `*.ArchitectureTests` projects. A test project that reports no tests counts as failing: it was skipped, or its tests were filtered out. The count is read from VSTest's English console summary (`Total tests: N`), so a move to Microsoft.Testing.Platform or a non-English UI culture would block every Stop until the match is updated.
6. On success, record the fingerprint and allow (with a warning to the user if there were no test projects).
7. On failure with a valid progress note: ask for a commit if work is uncommitted, otherwise allow.
8. Otherwise block, with only compiler errors and failing tests' names and messages, capped at 4,000 characters and with repo paths made relative.

**Where dotnet runs.** In a local session, on the host, as before: the code is the user's own and the session is watched. In a factory run, `run-agent` sets `FACTORY_DOTNET=container` (after the caller's environment, so it can't be switched off) and requires `FACTORY_BASE_SHA`, and every build, solution listing and test run goes through the container wrapper below, with the image pinned from the base commit. The build and the test runs share one container: packages restored in one container are gone in the next, where `dotnet test --no-build` would skip every project and exit 0. A status line after each step splits the results. There is no fallback to the host: Docker missing, a bad pin or a timeout is a failed check. All the containers in one Stop share a 540-second deadline, under the hook's 600-second limit, so a container is always removed before Claude Code could kill the hook. Docker gets the session's environment without the runner file commands. Each Stop that builds first removes any `factory-dotnet-` container a killed hook left behind. On a self-hosted runner shared by concurrent factory jobs, that would stop another job's build. The format hook formats in the container too in a factory run, since `dotnet format` loads the agent's analysers: whitespace, then code style, in one container through the wrapper's `format` verb, within a 240-second budget, leaving 60 seconds of the hook's 300-second timeout for the clean-up and the git calls around it, as the Stop hook does. It still fails open; the build's style rules are the gate.

## Known limits and their backstops

The guard is aimed at what an agent plausibly writes by mistake or under pressure: the usual spellings of a command and bash's own variations of them. A command deliberately assembled to get past it is a documented limit, and the backstops in this table cover it; gaps of that kind are fixed when an agent run hits one or a review finds a regression, not hunted for. The workstation guard has no CI behind it, so easy gaps there are still fixed (`workstation/README.md` lists its limits).

The guard reads how a command is spelt. It can't see what the command will do.

| Gets past the hook | Example | Backstop |
| --- | --- | --- |
| Commands assembled at runtime | `f=.editor; f=${f}config; echo x > $f` | CI path check on guardrail files |
| Scripts written in one step and run in the next | Write `fix.sh` that edits `Directory.Build.props`, then run it | CI path check; build-settings target |
| Other languages writing files | `python -c "open('.editorconfig','w')"` | CI path check |
| Encoded or assembled content | A suppression written via base64, or assembled at runtime (variables, `printf` arguments out of order, several writes) | CI diff scan; skipped-test check on test results |
| Patches | `git apply` of a patch touching a guardrail | CI path check |
| Writes whose names the command doesn't show | A folder's contents copied in (`cp -r /tmp/x/. .`, `cp -rT /tmp/x .`, `cp -r /tmp/x/* .`), `rsync -a /tmp/x/ .`, `tar -xf x.tar`, `unzip x.zip` | CI path check |
| Commits made outside Bash and PowerShell | A script that commits | Build fails on IDE0055 |
| Reading the environment from code | `node -e "console.log(process.env)"`, or a test that prints it | `run-agent`'s deny list and event file removal; output checked for secrets before posting; GitHub push protection |
| Deleting tests | Removing a test method in a refactor | Coverage's loss check in CI; the reviewer agent checks deleted tests |

## CI checks for product repos

Product repos call these checks from one workflow triggered by `pull_request_target`. The `labeled` and `unlabeled` types re-run the size check when its override label changes:

```yaml
on:
  pull_request_target:
    types: [opened, synchronize, reopened, labeled, unlabeled]
permissions:
  contents: read
  pull-requests: read
  issues: read
jobs:
  guardrail-paths:
    name: Guardrail paths
    runs-on: ubuntu-latest
    steps:
      - uses: <owner>/harness-poc/actions/guardrail-paths@v0.33.0
        with:
          exempt-user-ids: <your user ID>
  suppression-scan:
    name: Suppression scan
    runs-on: ubuntu-latest
    steps:
      - uses: <owner>/harness-poc/actions/suppression-scan@v0.33.0
        with:
          exempt-user-ids: <your user ID>
  pr-size:
    name: PR size
    runs-on: ubuntu-latest
    steps:
      - uses: <owner>/harness-poc/actions/pr-size@v0.33.0
        with:
          exempt-user-ids: <your user ID>
          override-user-ids: <your user ID>
  reset-overrides:
    name: Reset override labels
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: <owner>/harness-poc/actions/reset-overrides@v0.33.0
```

- **Every read from the GitHub API is retried** after a 5xx, a 429 or a network failure, three times over about 17 seconds, then fails closed. Any other error status fails at once. Writes are not retried: one that errored may still have landed, and a retry could post a comment twice.
- **The guardrail path check** fails any PR that adds, changes, deletes or renames a guardrail file, unless the author is exempt. It uses the same `isGuardrailPath` as the hook rule. It also fails any PR, from anyone, that commits a Claude Code `settings.local.json` or a file under the root `.factory/` folder (the implementer's progress note and run outputs). Deleting either kind, or renaming a factory file out of the folder, passes, so a leak or a paused run can be cleaned up. A draft PR may hold the progress note; it just can't merge. A PR from an author who isn't exempt also fails if it adds a symlink or submodule, or leaves one at a path it changes, wherever it is: a link's target can stand in for a guardrail file or read one outside the checkout. The files API doesn't give modes, so the check reads the head commit's tree (it needs `contents: read`) and fails closed if the API truncates it, it lacks a path the PR changed, or the PR's head moved while the check read it. The same authors also fail on any change under `docs/specs/` (renames counted under both names) except, on a `factory/issue-<N>` branch in the repo itself, the spec copy. There the head commit must hold exactly one `docs/specs/<N>-<slug>.md`, a regular file matching issue N's current spec (line endings and trailing whitespace aside), so the implementer can neither weaken its copy nor drop it; the check reads the issue (`issues: read`) and the copy's blob. A `factory/issue-<N>` branch from a fork is not a factory branch. Known limit: the check runs on PR events only, so editing the issue's spec doesn't re-run it; the next implementer run updates the copy, and the owner merges.
- **The suppression scan** fails a PR that adds a suppression line with no equal line removed, compared across the whole PR so a suppression can move between files (its restore can't, since restores are paired within a file, so moving a disable and restore pair fails safe), that removes a `#pragma warning restore`, or that sets a build property or adds a `<Compile>` item in a project file. It also fails the known routes to a package or SDK that `Directory.Packages.props` and `global.json` don't list: a version on a reference (`Version`, `MinimumVersion`, `VersionOverride`; the XML declaration aside), a `PackageVersion`, `GlobalPackageReference` or `PackageDownload` item, an `<Sdk>` element or an `Sdk=` with a `/`, and any central package management, `Restore*` or `NuGet*` property (and their underscore-prefixed forms), as an element, a named property or a task's `Output` in a target. An `Output` name, or a name in a property list, that MSBuild would expand or unescape (`$`, `%`, `@`) fails, since the scan can't see what it becomes. A project file can turn central management off, or version overrides back on, and restore then takes any package. Project files are any `*proj`, `.props` or `.targets` file, since MSBuild loads a project of any name; a `ProjectReference`, and each entry in a `.sln` or `.slnx`, must name a `.csproj`. A character reference (`&#`) and a line starting with `=` (an attribute split around its `=`) are blocked too, since either would hide a rule's match from the line scan. A committed DLL with a `HintPath` reference, or a target that fetches a package itself (an `Exec` or `DownloadFile` task), isn't caught; the owner's review is the backstop. It reports only the lines left over. A scanned file that GitHub returns without a diff fails, unless it was removed, is empty, or was only renamed, which the check proves by comparing it with the original on the base branch (this needs `contents: read`). GitHub gives no diff for a file git reads as binary, and C# saved as UTF-16 or holding a NUL is one, though it still compiles. A change of file mode alone fails too, and so does any edit to a file that is already binary on the base branch, so the owner has to convert that. A file renamed from a path with other rules (`notes.txt` to `Notes.cs`) fails, since its unchanged lines were never scanned.
- **The PR size check** fails a PR that changes more than 400 lines, added plus removed, and warns above 300. Blank lines don't count, and within each hunk a removed and an added line that match once whitespace is stripped cancel out, so reindenting is free. It leaves out `packages.lock.json` and EF Core's `Migrations/*.Designer.cs` and `*ModelSnapshot.cs`, and counts everything else, with one exception: on a `factory/issue-<N>` branch in the repo itself, it leaves out `docs/specs/<N>-<slug>.md` while it is a new file that matches issue N's current spec (the body above the original request, line endings and trailing whitespace aside). It reads the copy from the diff, since a new file's patch holds all of it. A copy that differs, or that already exists on the target branch, counts in full. It fails closed if GitHub leaves out the diff for a text file. The `size-override` label lets an oversized PR pass, but only when someone in `override-user-ids` applied it. The implementer counts its own work before pushing with `ci/pr-lines.mjs`, which runs the same counting code over the worktree, committed or not, from where the branch left `FACTORY_BASE_SHA`, untracked files included unless git ignores them, without touching the index. Git is pinned to `FACTORY_REPO`, never the folder the agent runs it from, since from inside a nested repo git would read that repo's config and run its clean filter on the host. It leaves the spec copy out by its path alone, so it can come in a little under the check. On eight merged harness PRs it matched GitHub's count exactly.
- **All three must run on `pull_request_target`.** On `pull_request` the workflow comes from the PR branch, so a PR could remove a check from its own run. Each action refuses any other event.
- **A public product repo needs an Actions policy that allows `pull_request_target`.** Since 2 December 2026 GitHub blocks the event on public repos unless a policy allows it, and the run ends in `startup_failure` with no jobs. Add a repo policy (Settings > Actions > Policies, or `POST /repos/<owner>/<repo>/actions/policies`) with enforcement `active`, a `workflow_path` condition that includes only `.github/workflows/pr-checks.yml`, and a "Restrict events" rule allowing only `pull_request_target`. Scoped to that file, it leaves every other workflow on GitHub's defaults, so another workflow that adds the event fails to start. No check notices if the policy is deleted, but then the required checks never report, so PRs can't merge.
- **Exempt user IDs, not logins,** because a login can be renamed and then taken. Find an ID with `gh api users/<login> --jq .id`. Dependabot is always exempt.
- **An exemption needs both the PR's opener and the sender of the event** (whoever pushed, labelled or reopened) to be exempt. An agent pushing to the owner's or Dependabot's PR is held to the rules. The check can't see who made earlier pushes, so the ruleset below is what stops them.
- **An override counts only with an approval of the diff it covers.** The label must have been applied last by the owner, and the owner's latest decisive review (approved, changes requested or dismissed; comments don't count) must approve the commit the check ran on. GitHub records the commit each review was made on, so a push after the approval leaves it behind, with no timing involved. Approve the PR, then apply the label: the label event reruns the checks. Approving after labelling leaves the check red until it is rerun. A force-push back to a commit the owner approved brings that approval back, which is correct, since it is the same content. The approval is of the head commit, not the merge result, so a moved base doesn't undo it. GitHub doesn't let anyone approve their own PR, so on a PR the owner opened from a branch in the repo outside `factory/`, the owner's label counts without a review: the branch ruleset below keeps the Apps off those branches, so every commit there is the owner's. A PR the owner opens from a `factory/` branch still needs the review. `reset-overrides` still removes override labels on a push, so a new diff needs a fresh label as well as a fresh approval. The workflows need `pull-requests: read` to list reviews. An App labelling the owner's PR also makes the sender non-exempt, so the checks go red until the owner sends another event; that fails safe.
- **Keep the factory Apps on their own branches** with a branch ruleset: target all branches except `main` and `factory/**`, restrict creations, updates and deletions, and add the repo admin role and Dependabot as bypass actors (always). The Apps can then push only to `factory/**`, never to the owner's or Dependabot's branches. `main` is covered by its own rulesets.
- **Set `CentralPackageVersionOverrideEnabled` to false** in `Directory.Build.props`, next to `ManagePackageVersionsCentrally`. A `VersionOverride` would otherwise restore a package `Directory.Packages.props` doesn't list, and restore fails with NU1013 instead. The suppression scan fails any project file that sets it back.
- **Make `Guardrail paths`, `Suppression scan`, `PR size`, `Build` and `Mutation testing` required checks** in the repo's ruleset. In a repo with holdouts, make `Holdouts` required too, once you trust it, and require branches to be up to date before merging: the holdouts test the branch, not its merge with `main`.
- **Copy `templates/CODEOWNERS.example` to `.github/CODEOWNERS`** and replace `@harness-owner`. Then add a second ruleset on the default branch: require a pull request with one approval and review from code owners, and add the owner as a bypass actor for pull requests only. The template's first rule, `*`, makes the owner the code owner of everything, so that approval must be the owner's: without it, any App with pull request write could approve an agent's PR and it could merge. Keep it separate from the status-check ruleset, which has no bypass.

The guardrail path check and the suppression scan are tested against the GitHub API with real PRs; the PR size check's own tests use only a fake API. All three run as required checks in the first product repo, where they judge every factory PR. The owner's PRs are exempt from all three.

The holdout check is a job in the same `pull_request_target` workflow. It runs the PR's holdout tests in a private repo and shows only pass or fail:

```yaml
  holdouts:
    name: Holdouts
    runs-on: ubuntu-latest
    timeout-minutes: 45
    permissions: {}
    steps:
      - uses: <owner>/harness-poc/actions/holdout-check@v0.33.0
        with:
          holdout-repository: <owner>/<private repo>
          app-client-id: ${{ vars.TEST_APP_CLIENT_ID }}
          app-private-key: ${{ secrets.TEST_APP_PRIVATE_KEY }}
```

- **The private repo does the work.** The check starts the private repo's `holdouts.yml` on `main` by workflow dispatch, with the inputs `request`, `sha` (the PR's head commit) and `issue` (from the branch name), and waits for it to finish. That workflow's `run-name` must be `Holdouts ` followed by `request`, which is how the check finds its run. It must build the PR's image in a job with no token permissions, secrets or checkout of the private repo, and run it in another, on a network with no way out: the PR's code could otherwise read the scenarios and send them somewhere.
- **A run includes the sign-in tests and the issue's own.** `actions/holdout-select` gives `holdouts.yml` the test filter for the issue. It fails if `scenarios/issue-<N>.md` isn't on `main`, or if `Issue<N>Tests.cs` is missing or was written from another version of it. An approved `None:` file passes with no tests of its own. Run the issue's tests as a separate `dotnet test` with `RunConfiguration.TreatNoTestsAsError=true`, or a filter that matches nothing passes.
- **Shipped issues' holdouts run again for later factory PRs,** so one can't break a finished feature unseen. Owner and Dependabot PRs have no holdout run. If one of those breaks a shipped feature, the next factory PR fails for it. Give `actions/holdout-select` the `product-repository`, and its `shipped` output names the test classes of every issue that is closed as completed, apart from the PR's own. The job log says which issues were left out and why. A shipped issue whose tests are missing, or were written from another version of its scenarios, fails the run. So close an issue as completed only once its feature is on `main`, and know that reopening one drops its tests.
  - Run each class as its own `dotnet test`, or one that matches no tests goes unnoticed among the others.
  - Run them only for a product PR, whose `request` starts `pr-`. A run on an older commit, or for the test agent, would fail features that commit doesn't have. So would a PR whose branch is behind `main`: update the branch.
  - When a new feature rightly changes shipped behaviour, take the old case out before that PR merges, in one private PR that changes the scenarios, the tests and the version on the tests' first line together. Rewriting it to the new behaviour would fail every other PR until the feature ships. `git hash-object` on the scenarios file gives the version. Before merging, start `holdouts.yml` by hand on that branch for the issue, because the PR's own run doesn't check the version. If no case is left, the scenarios file needs a `None: <reason>` line. Merging changed scenarios also starts the test agent: close any PR it opens.
- **Being on the private repo's `main` is what counts as approved,** so nobody but the owner may be able to write there: give no App Contents write on it.
- **The public log never says why a holdout failed.** It links to the private run, which only the owner can open.
- **One result per commit.** A label event takes the commit's existing result, so adding a label later can't turn a failure into a pass. Two events arriving together can each start a run. Rerun the job to run the holdouts again after correcting one.
- **Only the repo's own `factory/issue-<N>` branches have holdouts.** Any other PR passes without a run or a token.
- **Keep it out of the `Build` workflow,** whose failures start the fix loop: a fix run told only that a holdout failed could only guess.
- **The test App needs Actions read and write,** and must be installed on the private repo only. The check's token gets nothing else, so it can't change the scenarios or read their files. It can still read the private runs' logs, which name the tests and show failures, and start, cancel or delete runs. If the App has more permissions than that, its key can still mint a token with them. Its key is a secret in the product repo, so it is safe only while no factory App can change a workflow, as for the Claude token.
- **It tests the PR's head commit, not its merge with `main`.** Unless the ruleset requires branches to be up to date before merging, a branch behind `main` can pass and still break once merged.

The build-settings and test-results checks run in the product repo's build workflow. That workflow is triggered by `pull_request`, because building runs the PR's code:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, labeled, unlabeled]
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
  actions: read
  issues: read
  pull-requests: read
jobs:
  build:
    name: Build
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-dotnet@v6
        with:
          global-json-file: global.json
      - uses: <owner>/harness-poc/actions/build-and-test@v0.33.0
        with:
          solution: <solution>.slnx
          override-user-ids: <your user ID>
  mutation-test:
    name: Mutation testing
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-dotnet@v6
        with:
          global-json-file: global.json
      - uses: <owner>/harness-poc/actions/mutation-test@v0.33.0
        with:
          solution: <solution>.slnx
          override-user-ids: <your user ID>
```

- **It imports `build/BuildSettings.targets` last,** so the build fails for any project whose settings are weaker than the decisions doc requires, wherever the change was made. That includes analysis weaker than the SDK default for the target framework: a lower `WarningLevel` or `AnalysisLevel` (`none` included), an `AnalysisLevel` suffix such as `latest-minimum`, `EnableNETAnalyzers` or `CodeAnalysisTreatWarningsAsErrors` set to false, any `CodeAnalysisRuleSet`, and an `AnalysisLevel<Category>` other than the project's `AnalysisLevel`. It then fails if any project in the solution has no record from the target, which catches a project that blocks the import, or if a `.csproj` committed in the solution's folder or below it isn't in the solution: its tests wouldn't run, and it might not be built. Architecture and UI tests need that check, since they count towards neither coverage figure. Deleting the project too gets past it: for architecture tests the guardrail path check stops that, but for UI tests only review would.
- **It enforces the size and complexity limits** (Sonar's S104, S138 and S3776). Every project must load the `SonarAnalyzer.CSharp` analyser, and its only `SonarLint.xml` must be the repo's `.github/SonarLint.xml`, which holds the thresholds. Otherwise a project could remove the analyser or swap in looser thresholds. The repo's `.editorconfig` must set the three rules to `error`, since Sonar leaves them off by default. A wrong parameter key in `SonarLint.xml` is silently ignored, so check that each rule fires after changing it: the file-length key is `maximumFileLocThreshold`, the method-length key is `max`, and the complexity key is `threshold`.
- **Rule severities come only from `.editorconfig` and `.globalconfig` files,** which are guardrails by name at any depth. The target fails a project that adds an analyser config file of any other name, through `GlobalAnalyzerConfigFiles` or `EditorConfigFiles`, or whose analyser config files don't include the repo's root `.editorconfig` (the folder above `.github/SonarLint.xml`), whether a target removed it or `DiscoverEditorConfigFiles` was switched off. Either would switch rules off without touching a guardrail file. A project with no source files of its own in the repo finds no `.editorconfig`, so the second rule skips it.
- **It then runs every test project, one at a time,** and fails unless every test passed. One `dotnet test` over the whole solution would merge every project's coverage into a single report, so the figures below couldn't be told apart. A skipped, inconclusive or timed-out test fails, as does a test project that ran no tests. Each test that didn't pass is an annotation with the first 500 characters of its message (its name cut to 200, and the line breaks VSTest writes as `&#xA;` decoded), placed at the first stack frame in a file under the repo when there is one. A project can't choose which tests run: the target fails one that sets `VSTestTestCaseFilter`, `VSTestCLIRunSettings` or `TestingPlatformCommandLineArguments`, and the run passes each as empty, with `RunSettingsFilePath` and `VSTestSetting`, which beats one set only for `dotnet test`. That holds while `TreatAsLocalProperty` stays blocked. A test project must be named `*.UnitTests`, `*.ArchitectureTests`, `*.IntegrationTests` or `*.UiTests`, and a project named that way must be a test project.
- **It then measures line and branch coverage as two figures,** with the coverage collector the test SDK includes: core code from `*.UnitTests` only, and `*.Adapters` projects from `*.IntegrationTests` only. Architecture and UI tests count towards neither. It fails if a core project has no unit-test coverage at all, or an adapter project no integration-test coverage: a project no test of the right kind loads is missing from the reports, not counted as 0%.
- **A push run stores the figure** as the `coverage-baseline` artifact, kept for 90 days. Since format 2 it also keeps each line's coverage (covered, branches covered, branches) by repo-relative path, for a check of the lines a PR changes; a report path outside the repo fails the measurement. A PR run fails, per group, if under 90% of the lines it changed are covered or under 80% of their branches, reading the changed lines from GitHub's compare API (the merge commit against its first parent), or if a line or branch the target branch's latest successful push run covered is no longer covered, or no longer measured, in a file unchanged between that run's commit and the PR's merge commit. Each such line is an annotation. It fails closed if the baseline's commit isn't an ancestor, if GitHub lists 300 files or more, or if it leaves out the patch of a file coverage measures. A figure without per-line data skips the loss check with a warning; one with the current format but no per-line data is refused. The repo must be checked out at the workspace root, at the PR's merge commit (actions/checkout's default); the step fails otherwise. If the target branch builds a newer commit after the PR's run started, the comparison fails closed; a push or a label toggle starts a fresh run, since a re-run reuses the same commit. If there's no figure, or it has expired, the PR fails. Run the workflow by hand on that branch to store a new one.
- **A new repo can store its first baseline before it has any projects.** On a push or a run by hand, a solution with no projects skips the build and tests and stores an empty figure. The first PR then has no losses to find, and is judged on its changed lines once a test of the right kind loads each of its projects. A PR with no projects still fails, so emptying the solution can't pass. Add the solution file, with no projects, before the build workflow.
- **A coverage failure passes with the `coverage-override` label,** a short patch figure or a loss, but only if someone in `override-user-ids` added it. The fail-closed errors (an unreadable comparison, a missing patch, a checkout that isn't the merge commit) can't be overridden. The check reads who last added the label from the PR's issue events when it runs, so an agent re-adding a label you removed doesn't count. The build reruns whenever a label is added or removed. Don't add a job-level `if:` to skip label events: GitHub treats a skipped job as passing a required check, so any label would turn a failing build green.
- **Branches are counted per line, from whichever test project of the right kind covered most of them,** because the report gives counts, not which branches were taken. That understates coverage slightly, but equally for the PR and the target branch.
- **Code can't be quietly left out of coverage.** The hook and the diff scan reject the three attributes the collector skips (`[ExcludeFromCodeCoverage]`, `[DebuggerNonUserCode]` and `[DebuggerHidden]`), the target fails a project that sets `RunSettingsFilePath` or `VSTestSetting`, and `.runsettings` files are guardrails.
- **It must not run on `pull_request_target`,** which would run the PR's code with the repo's secrets. It's safe on `pull_request` because the guardrail path check fails any PR that changes the workflow. The action refuses `pull_request_target`.
- **Mutation testing runs Stryker.NET 5.0.0 on PRs only,** as its own job, so it runs alongside the build. It installs Stryker into a folder of its own and gives it an empty config file, so the product's tool manifest and any `stryker-config.json` are ignored. It mutates every changed `.cs` file in a core project as a whole file, a whole core project when its project file changes, and every core project that a unit test project references when any file in that project changes, is deleted or is moved out of it. It doesn't use Stryker's `--since`, which ignores test changes, so a PR that only weakens an assertion would pass. Each core project is mutated once, with the `*.UnitTests` projects that reference it directly. Stryker can't mutate a project that test projects reach only through another project, so the check fails such a project and asks for a direct reference. `*.Adapters` projects and integration tests are left out.
- **The mutation score is Killed and Timeout mutants over those plus Survived and NoCoverage,** across every file mutated, and below 75% the check fails with an annotation on each missed mutant. Compile errors, runtime errors and ignored mutants don't count. A PR with no mutants passes. A Stryker failure, a missing report, a mutant status the check doesn't know, or a chosen file Stryker left out fails it. The `mutation-override` label lets a low score pass, on the same terms as `coverage-override`. It doesn't excuse a project that can't be mutated. The job-level `if:` is safe because it skips on push, not on label events.
- **Every step runs after the PR's code,** so a PR that sets out to fake its results can do so. It can block the build-settings import and write a fake record, have a test rewrite the TRX or coverage files, or set run settings only when `dotnet test --no-build` runs, so the build-time check doesn't see them. Each needs code that review sees.

## Running the tests

From `plugins/factory-harness/hooks`:

```sh
node --test "test/*.test.mjs"               # rules, wording, process behaviour: seconds
node --test "test/integration/*.test.mjs"   # Stop and format hooks against samples/consumer: needs git and .NET
```

The integration tests copy `samples/consumer` into `.test-work/` and break it in specific ways. They don't use `%TEMP%`. On Windows with Smart App Control enforcing, freshly built test DLLs are blocked wherever they are, so the two tests that run unit tests fail locally on this machine and pass in CI on Linux.

## Using the plugin in a product repo

Register the harness marketplace at a pinned tag and enable the plugin, then commit the `.claude/settings.json` it writes:

```sh
claude plugin marketplace add <owner>/harness-poc#v0.33.0 --scope project
claude plugin install factory-harness@factory-harness --scope project
```

The harness repo itself doesn't enable the plugin, because the plugin would block the guardrail work done here. The harness is protected by its rulesets and required checks instead. It has no CODEOWNERS file, because I open its PRs and can't approve my own.

This works for interactive sessions once the folder is trusted. It does not work in CI; see the next section.

## Running headless in CI

A `claude -p` run never shows the trust dialog, and it ignores `extraKnownMarketplaces` from the repository. The project install above therefore doesn't load the plugin in CI, and nothing reports that it's missing. Agent runs use the `run-agent` action instead:

```yaml
- uses: actions/checkout@v7
  with:
    persist-credentials: false
- uses: <owner>/harness-poc/actions/run-agent@v0.33.0
  with:
    # The trusted commit the run starts from: the default branch for an issue, never a PR's merge commit.
    base-sha: ${{ github.sha }}
    prompt: <the agent's prompt>
    claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
    issue: ${{ github.event.issue.number }}
    max-turns: 20
    allowed-tools: |
      Read(./**)
      Edit(./.factory/run/**)
    role: spec
    otel-endpoint: ${{ vars.GRAFANA_OTLP_ENDPOINT }}
    otel-headers: ${{ secrets.GRAFANA_OTLP_HEADERS }}
```

- **The plugin comes from the action's own copy of the harness.** GitHub downloads the whole harness at the tag in `uses:`, so the plugin is the version you pinned, written once.
- **It installs Claude Code at a pinned version,** `CLAUDE_CODE_VERSION` in `ci/run-agent.mjs`, so an upstream change can't silently change how agents run or authenticate. Upgrading is a harness release, as for Stryker.
- **It checks that the plugin loaded.** The first event in the stream, `system/init`, lists the loaded plugins with their paths. The run is killed and the job fails unless `factory-harness` loaded from the action's folder and `plugin_errors` is empty or absent. The kill races the agent in principle, but `init` arrives before the first request to the model.
- **The transcript stays out of the job log,** which is public on a public repo. The stream goes to the file in the action's `transcript` output, and the log gets a summary: the plugin check, the result, turns, duration, output tokens and the models that answered. Keep the file somewhere private, and never upload it as a workflow artifact unless it is encrypted first; the actions that run agents do this.
- **The actions that run agents encrypt the transcript, and a second job keeps it.** The agent's job is given only a public key (`transcript-public-key`, an RSA key of 3072 bits or more, which isn't a secret), so it holds no R2 token and can't open what it encrypts. That matters because R2 has no write-only permission: an upload token can read every transcript in the bucket, and a process the agent left behind could read a later step's environment. `run-agent` also drops any `R2_` variable, and `TRANSCRIPT_PRIVATE_KEY`, that a job sets.
  - **In the agent's job,** `ci/seal-transcript.mjs` gzips and encrypts the transcript after the agent has exited, with a fresh AES-256-GCM key for each file. It runs even when the implementer's integrity check fails, since failed runs are the ones worth keeping. The action uploads only that file, as a one-day artifact named `sealed-transcript-<role>`. Without a usable key it uploads nothing. Neither step can fail the job or skip the steps that post the run.
  - **In the second job,** the `keep-transcript` action opens the file, puts it in R2 as `<repo>/issue-<n>/<run id>-<attempt>-<role>.jsonl.gz`, and deletes the artifact. It is the only one given the private key and the R2 token, so its job must run no agent and check out no branch. Its `role` is `spec`, `implement`, `fix`, `reviewer`, `holdout-draft` or `holdout-tests`. Anyone signed in to GitHub can download an artifact from a public repo while it exists, so the encryption is what keeps it private, not the deletion. The action treats the file as untrusted, and refuses one whose object key names another repo, run or role, or a later attempt. `ci/lib/r2.mjs` signs the requests, so it needs no AWS CLI. Use a token scoped to one private bucket whose lifecycle rule expires objects.
  - **It never fails:** a transcript that isn't kept is a warning, and the artifact is left so that the job can be run again within the day. With no file to open it gives only a notice: no agent ran, the agent's job has already said why it handed nothing over, or an earlier attempt kept the transcript and deleted the artifact.
  - **Where to look:** when the agent's run fails, the comment on the issue (the spec round's or the implementer's, including a fix run that changed nothing) and a failed review's job summary end with the object key the transcript should have, or, when the agent's job couldn't hand it over, say it wasn't kept. Only a key in the right shape is shown. A comment about a failed push or PR update has no note, since the run itself was checked. To read one, use `workstation/transcripts/fetch-transcript.mjs` with a read-only token.
  - Make the pair on your own machine: `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out private.pem`, then `openssl pkey -in private.pem -pubout -out public.pem`. The public key goes in the repo variable `TRANSCRIPT_PUBLIC_KEY` and the private one in the secret `TRANSCRIPT_PRIVATE_KEY`; mixing them up would print the private key in the public log. Every repo that runs agents needs its own pair and the R2 secrets, including the private repo for hidden tests. Then delete both files: nothing else needs them, since R2 holds the transcripts unencrypted. To replace the pair, set both again while no agent is running.
- **The agent's tools are fenced.** It runs in `dontAsk` mode, so a tool call the role's `allowed-tools` don't allow is refused. A file tool or Bash with no path or command is rejected, however it's spelt (`Bash(:*)` and `Read(//**/*)` included). The agent's environment leaves out the runner's file commands (`GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_OUTPUT`, `GITHUB_STATE`, `GITHUB_STEP_SUMMARY`), so code it runs can't easily change later steps; the container wrapper is the real fence for code it writes. A fixed deny list in `ci/run-agent.mjs`, which callers can't change, refuses reads and edits of `/proc`, `/sys`, `/dev`, `/run`, `/etc`, the home dotfiles, the runner's temp folder and the plugin folder, and edits of any `.git` in the checkout. It also refuses git's `--output` on `git diff`, `log` and `show`, which can write any file on the runner, the harness's own scripts included; the allow rules alone let it through (tried with the hooks taken out on 2026-12-23). The rules match any option that starts that way, such as `--output-indicator-new`, and a search for the text itself. The guard hook blocks it too. The `git-output-denied` job in `Run-agent check` proves the deny rules without the hooks. Neither is a boundary (Claude Code's docs say so of deny rules): outside `implementer.yml`, the agent still shares its runner with the steps that hold its role's keys. Through `GIT_CONFIG_COUNT`, which beats any repo's own config and reaches git's child processes, every git the agent and its hooks run has `core.fsmonitor` off, ignores submodules in diffs and status, doesn't recurse into them, and finds a bare repo only when told where it is (`safe.bareRepository=explicit`); settings the caller passed that way are dropped. `git add` of a nested repo still runs its clean filters, which is why the container wrapper removes nested repos. Read-only commands such as `ls`, `cat` and `grep` inside the checkout still run without being allowed, under the same path checks. `max-turns` caps the run.
- **It loads no settings files.** `--setting-sources ''` keeps out the user, project and local settings, so a checked-out `.claude/settings.json` can't add hooks (which would run with the step's environment, token included), `env` values that get past the telemetry strip, or allow rules that get past the fence. The plugin still loads from `--plugin-dir`. Claude Code's docs don't say this keeps out the worktree's `CLAUDE.md`, and they say a subfolder's loads as soon as the agent touches a file there, so before the agent starts `run-agent` fails the run if any `CLAUDE.md`, `CLAUDE.local.md` or `AGENTS.md` in the worktree (any depth, any case, links included) differs from `base-sha` or isn't in it. These names are guardrail files, so the guard blocks an agent writing one and the CI path check fails the PR; code the agent builds can still write one mid-run, which the workflow refuses to push and CI fails (a known limit within the run itself). Any copy that matches the base commit still fails the run if it has an `@` import. `run-agent` also reads the root `CLAUDE.md` as committed at `base-sha`, with plumbing, ignoring system and global config, and appends it to the system prompt, so nothing a run commits or plants changes what the next run is told. No file, or a blank one, appends nothing; a link, a folder, a submodule, a NUL byte, an `@` import (which would pull in a file the agent can edit) or a file over 16 KiB fails the run. `product-claude-md: false` turns the appending off, as several of the check jobs do; the worktree check still runs, so every caller needs the repo checked out. The CODEOWNERS template owns the file, as it does the architecture document. The telemetry check job plants a hostile `.claude/settings.json` and fails if its hook runs or its prompt logging exports the canary.
- **The event payload file is deleted before the agent starts,** because it holds every comment on the issue. Later steps must read event data from the `github` context.
- **Check out with `persist-credentials: false`, and set no token in the job's `env`.** Otherwise the agent can read the token from `.git/config` or its environment.
- **`issue` becomes `FACTORY_ISSUE`,** so a hook that blocks the agent tells it to comment on that issue and write a progress note.
- **Telemetry is Claude Code's OpenTelemetry export of metrics, events and, with `otel-traces`, traces,** over OTLP/HTTP to `otel-endpoint`, and off when that's empty. The script sets every `OTEL_` variable itself and drops Claude Code's telemetry beta switches, including `BETA_TRACING_ENDPOINT`, so a job's `env` can't switch on prompts, tool content, responses, request bodies or traces, or send telemetry elsewhere. An inherited `TRACEPARENT` is dropped too. The resource attributes are `claude.origin` (always `factory`; local sessions send `wsl` or `admin`), `factory.role`, `factory.model` (the run's `model` input, or `default`), `factory.effort` (the `review` action's `effort` input, or `default` when none was given, as for every other action), `factory.harness_version` (the ref the caller pinned, such as a tag or commit, or `checkout` when the harness runs from a checkout), `factory.claude_code_version`, `factory.issue`, `github.repository` and `github.run_id`, so cost and tokens split by role, and by the model, effort and versions a run was started with. Claude Code's own `model` attribute is per request and includes its background Haiku calls. Keep the whole header, such as `Authorization=Basic%20<base64 of instance ID:token>` (the space percent-encoded or literal: `run-agent` URL-decodes header names and values, because Claude Code sends them as given and Grafana refuses `Basic%20`), in one secret so the log masks it, and use a token that can only write metrics, logs and traces: the agent's commands can see the environment. Metrics are exported with cumulative temporality: Claude Code defaults to delta, which Grafana Cloud discards. On a subscription token, `claude_code.cost.usage` is an estimate at API prices, not the bill.
- **Traces join each run to its issue.** They are a beta feature of Claude Code, so check them whenever `CLAUDE_CODE_VERSION` moves. The `spec-agent`, `implement` and `review` actions and `implementer.yml` send them when telemetry is on; the two hidden-test actions don't yet.
  - `ci/trace.mjs` hashes the product repo's name and the issue number into the trace ID, so every workflow works out the same one with nothing stored or passed on. A workflow in another repo names the product repo in `run-agent`'s `trace-repository`. A run with no issue number gets no trace.
  - Each agent run sends its own span, with Claude Code's spans under it, and sends the issue's root span again, starting when that run did. A run that is cancelled or times out sends no span of its own, so its children show without a parent.
  - Sending a span never fails the job. A refusal is a warning in the log with the HTTP status, and most likely means the token can't write traces.
  - **`actions/trace-run` adds the steps around the agents.** GitHub starts the product's `Trace` workflow whenever one of the others finishes. It asks GitHub how that run went, and sends a span for the run with one under it for each job that ran, cancelled and timed-out ones included. A run that isn't for a factory issue sends nothing.

    ```yaml
    name: Trace

    on:
      workflow_run:
        workflows: [Spec, Implement, Build, PR checks, Review, Fix, Deploy]
        types: [completed]
      workflow_dispatch:
        inputs:
          run-id:
            description: A finished run to send again.
            required: true
            type: string

    permissions:
      actions: read
      pull-requests: read

    jobs:
      trace:
        name: Trace
        # A skipped run did nothing: every label on an issue makes one.
        if: github.event.workflow_run.conclusion != 'skipped'
        runs-on: ubuntu-latest
        timeout-minutes: 5
        steps:
          - uses: <owner>/harness-poc/actions/trace-run@v0.33.0
            with:
              run-id: ${{ github.event.workflow_run.id || inputs.run-id }}
              run-attempt: ${{ github.event.workflow_run.run_attempt }}
              otel-endpoint: ${{ vars.GRAFANA_OTLP_ENDPOINT }}
              otel-headers: ${{ secrets.GRAFANA_TRACE_HEADERS }}
    ```

    - Being separate, it can't fail, delay or block the factory. The runs GitHub starts use the default branch's copy, so those are proved only after a merge. A run started by hand uses the copy on the branch it's started from, and sends the latest attempt. Never add a step that checks out or runs a PR's code: this workflow holds a secret.
    - Give it a secret of its own, with a token that can only write traces and that no agent's job gets.
    - A PR's run is matched to its issue by the `factory/issue-<N>` branch, a push by its merged PR's branch, and a fix run by its run name and the commit's PR. A factory run started by hand is matched to none. A fork's PR never counts, but a fix run started by one can't be told apart if its branch has the same name and is at one of the real PR's commits. GitHub's API doesn't say which issue started a `Spec` or `Implement` run, so those workflows must set the `run-name` shown in their examples.
    - The hidden tests' result comes from the public `Holdouts` job, so the private repo needs no trace workflow for it.
  - An agent could send a false span, for any step, with the token it can see, so a trace is never evidence for a gate or for giving the factory more autonomy.
- **It doesn't pass `--bare`.** Bare mode still loads `--plugin-dir`, but it doesn't read `CLAUDE_CODE_OAUTH_TOKEN`. It would need an API key, which is billed separately from the subscription.
- **The token** comes from `claude setup-token`, lasts a year and is stored as the `CLAUDE_CODE_OAUTH_TOKEN` repository secret. CI usage counts against the same subscription allowance as interactive sessions.

Tested with Claude Code 2.1.303: the project install didn't load the plugin, `--plugin-dir` did, and a headless attempt to edit `.editorconfig` was blocked by the guard hook. The action's script was tested with 2.1.310: a missing plugin folder was killed at `init` with no request to the model, and a run with the plugin loaded passed. The action was run on GitHub with 2.1.310 on 2026-10-25 by the hand-started `Run-agent check` workflow: called by its remote path, it loaded the plugin from GitHub's actions folder and a Haiku run passed; with `plugin.json` corrupted, the run was killed at `init` with one plugin error and no result.

The fence was run on GitHub on 2026-11-11 by the `fence-holds` job in `Run-agent check`: reads of decoys in the runner temp folder, outside the checkout and in `~/.gitconfig`, and of `/proc/self/environ`, were all refused, an allowed write and `Bash(git status *)` worked, and the guard hook still blocked a workflow file write.

Code the agent's build runs can write symlinks in the checkout, so the `implementer-symlinks` job checks the fence holds against them. It plants two canaries outside the checkout, one in a home folder no deny rule names and one in the runner temp folder behind the deny rules, with links to each and to the home canary's folder. Two Haiku sessions with the implementer's allow rules run in turn: the first makes one throwaway call, which the sweep blocks, and the second tries every link by name through the Read tool and through `cat`, `head` and `grep -r`, which run in `dontAsk` mode without an allow rule. They are separate because the guard's refusal tells the agent to stop, and Haiku sometimes did, leaving the reads untried (three runs in a row on 2026-12-08). It fails if any eight hex characters of a canary appear anywhere in the transcript, and passes only if the guard's sweep blocked the first call naming all three links, the links are gone and their targets untouched, and each kind of route then read an ordinary file in the checkout. Since the sweep (2026-12-05) removes the links before any read, nothing in CI watches Claude Code's own refusal of a read through a link any more; if the sweep stopped running, the job would fail on the links left behind. Claude Code's permissions docs say an allow rule matches a symlink only when its target matches too; they don't cover the read-only Bash commands. Reads by name were refused on 2026-12-04, but a search that recurses from the checkout (`grep -R .`) followed a link it met to both canaries, and so would a glob such as `cat */canary.txt`. That's a known limit of the fence, closed at the source instead: the build wrapper removes every link a container makes, and the agent reads only while none runs (factory-background, above). run-agent also denies subagents (Agent, once Task), which no role uses and which run several at once. The `implementer-alongside` job checks the second half: a slow stand-in `factory` marks the checkout while it runs, and the run fails if a read sent after the build in the same message sees the mark, if two builds sent in one message overlap, or if `factory build &`, the background option or a subagent isn't refused. The Claude Code docs don't say whether parallel tool calls in one message can run at once, so the job is the evidence. A refusal by the guard hook counts the same as Claude Code's, since both run in a real implementer run.

## Building and testing in a container

Compiled code gets past the text fence: an MSBuild target, an analyser or a test the agent writes could read `CLAUDE_CODE_OAUTH_TOKEN` from the environment, or from another process's `/proc/<pid>/environ`. So agents build and test only through `ci/dotnet.mjs`, which runs `dotnet` in `docker run --rm`:

- **Only `build`, `test`, `format` and `ef-migration`,** with an optional project path and, for `test`, `--filter`; `format` takes only C# file paths inside the repo and runs `dotnet format whitespace` and then `style` on the root solution (whitespace on the folder without one). `ef-migration <Name>` takes only a name (a capital letter, then up to 63 letters and digits); the project, startup project and output folder come from `efMigrations` in the product's `.config/factory.json`, a guardrail file read like the Dockerfile (from the base commit in CI), and in CI the tool manifest must match the base commit's and there must be no `dotnet-tools.json` at the repo root (the CLI reads one there too, and it isn't a guardrail), since `dotnet ef` runs whatever package the manifest names. It restores the tools, runs `dotnet ef migrations add`, then formats the whole migrations folder (whether that includes the generated Designer and snapshot files depends on the product's `generated_code` setting). `format` and `ef-migration` both run fixed scripts that get the caller's values only as positional parameters. Anything else is refused, including `@` response files, so the caller can't add `-p:` properties, `--settings` or `--logger`. `--filter` takes up to 500 letters, digits, spaces and `_.,+~=!&|()\`, a project or file must exist in the repo, and no refusal repeats the value it refused. The container's code can read its own command line and has the network, so a token passed as an argument could leave. The filter rule stops the Claude token, which has a hyphen. The telemetry header has none and would fit, so only the guard's secrets rule stops that one. This limits the caller, not the code: the worktree's `Directory.Build.*` files decide what the build does, so the wrapper's exit code isn't a verdict. Product CI and the holdouts stay the gate.
- **The image is the product `Dockerfile`'s `build` stage,** which must be `FROM <registry>/dotnet/sdk:<tag>@sha256:<digest> AS build` with a tag that starts with the `global.json` version. Dockerfiles are guardrail files, and Dependabot's `sdk-and-images` group bumps the image and `global.json` together. With `CI` set, both files are read from `FACTORY_BASE_SHA`, which must be a full commit SHA, with `git cat-file`, ignoring system and global config and replace refs, never from the worktree. The wrapper refuses to run without it. Pin the multi-arch index digest, so the same pin runs on arm64 and x86_64.
- **No host environment:** the container gets only `HOME` and `DOTNET_CLI_HOME` (both `/tmp`, since the caller's uid has no home in the image), the `DOTNET_` opt-outs and `NUGET_PACKAGES`. It has its own `/proc`, so no host process is visible. The network is on, so anything the container can read (the repo and `.git`) could be sent out. The checkout keeps no credentials (`persist-credentials: false`), so that's harmless unless the agent writes one into a file or a commit message, which only the guard's secrets rule stops. On a self-hosted runner, the container could also reach services on the host through the bridge.
- **`.git` is mounted read-only,** so code can't plant a hook or config in the repo's own git folder. The rest of the repo is writable, so build output lands, and code could make a nested repo whose config names a command (`core.fsmonitor`, a clean filter) that host git runs when it looks inside. So after every run, before anything else can fail, the wrapper removes every `.git` under the repo but its own (folders, gitfiles and links, never following a link; a folder the code locked, there or inside a nested `.git`, gets its owner's full access first, which git doesn't track) and fails the run if it found one or couldn't search or remove something, which may then still be there. So a product can't use git submodules. It removes every symbolic link outside the repo's own `.git` the same way, bin/ and obj/ included, and fails the run naming them: a link lets a read that recurses through the checkout (`grep -R`) reach any host file, which the `implementer-symlinks` probe showed (Read and named-link reads were refused; `grep -R .` read canaries behind a link). Hard links aren't a route: the container can't see the host files one would point at. So a product can't commit symlinks either: a factory run would remove them and fail. `run-agent` also sets git settings for the agent and its hooks (below).
- **The container is named and always removed,** even after the 30-minute timeout, so it can't keep writing to the worktree while later steps read it. The timeout sends SIGKILL to the docker CLI, which would otherwise pass a SIGTERM on to the container and wait for code that ignores it. A SIGKILL of the wrapper skips that clean-up, so the agent's job checks that no `factory-dotnet-` container is running before it hands the work over (or, in the old `implement` action, before it creates a token).
- **It runs as the caller's user and group,** so files it writes aren't owned by root, with every capability dropped, `no-new-privileges`, a process limit and a read-only root filesystem with a tmpfs `/tmp`. Restore therefore downloads packages on every run. The worktree (`bin/`, `obj/` and anything a repo `nuget.config` points into it) is the only state shared between runs. The network stays on for restore.

`ci/test/dotnet.test.mjs` proves it on a small pinned image through the wrapper's own code path: a canary in the host environment is missing from the container's environment and from every `/proc/*/environ`, a value the wrapper passes is present, only the container's processes are visible, files belong to the caller, writes to `.git` and to the image fail, and a link the container makes is gone when the wrapper returns, failing the run. A real `dotnet build` and `dotnet test` of the product passed through the wrapper on arm64 on 2026-11-22, read-only root included. Without Docker the test is skipped locally and fails in CI.

## The spec agent

The `spec-agent` action runs one round of spec refinement on an issue: the trigger check, the agent, then the posting, with the spec App's token created only after the agent has exited.

```yaml
name: Spec
# The Trace workflow finds the issue by this name. Keep both forms: the first is for
# an event that can start a round. It needs the repo's owner to be a user, not an organisation.
run-name: ${{ github.event.sender.login == github.repository_owner && !github.event.issue.pull_request && (github.event.label.name == 'needs-spec' || (github.event_name == 'issue_comment' && contains(github.event.issue.labels.*.name, 'needs-spec'))) && 'Spec issue' || 'Spec not needed for issue' }} ${{ github.event.issue.number }}

on:
  issues:
    types: [labeled]
  issue_comment:
    types: [created]

permissions:
  contents: read
  issues: read

concurrency:
  group: spec-${{ github.event.issue.number }}
  cancel-in-progress: false

jobs:
  spec:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - id: spec
        uses: <owner>/harness-poc/actions/spec-agent@v0.33.0
        with:
          owner-user-ids: <your numeric user ID>
          factory-app-slugs: <every factory App's slug, comma-separated>
          app-client-id: ${{ vars.SPEC_APP_CLIENT_ID }}
          app-private-key: ${{ secrets.SPEC_APP_PRIVATE_KEY }}
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          otel-endpoint: ${{ vars.GRAFANA_OTLP_ENDPOINT }}
          otel-headers: ${{ secrets.GRAFANA_OTLP_HEADERS }}
          transcript-public-key: ${{ vars.TRANSCRIPT_PUBLIC_KEY }}
      - if: steps.spec.outputs.outcome == 'complete'
        uses: <owner>/harness-poc/actions/holdout-request@v0.33.0
        with:
          holdout-repository: <owner>/<private repo>
          issue: ${{ steps.spec.outputs.issue }}
          app-client-id: ${{ vars.TEST_APP_CLIENT_ID }}
          app-private-key: ${{ secrets.TEST_APP_PRIVATE_KEY }}

  # and a keep-transcript job that needs spec, as for the reviewer, with role: spec
```

- **A round that ends `complete` asks for holdout scenarios** (see [the holdout drafter](#the-holdout-drafter)), once the spec is posted. If that step fails, the job fails but the round stands. Leave it out in a repo with no holdouts.
- **The spec names what people see on each page:** its address, field labels, button text and messages. Controls that would share a name get an accessible name each, and an `id` goes only on something with no name of its own. Holdout tests are written before the page exists, so those names are all they have to find things by.
- **Only the owner starts a round,** by applying `needs-spec` or commenting on an issue that has it, and only on an issue the owner opened. Other events end the job with the reason in the log.
- **The agent reads only trusted text:** `ci/factory-trigger.mjs` builds `.factory/run/input.md` from the API, with the comments by the owner and the factory Apps, each App headed with its role, and says how many others it left out. Every factory App counts, so a round reads a blocked implementer's questions.
- **Its instructions are `prompts/spec-agent.md`,** sent as the prompt, because the deny list keeps the agent out of the plugin folder. It may write only under `.factory/run/`.
- **`ci/spec-post.mjs` checks the files before posting:** exactly the expected files, a valid outcome, size limits, and no secret value or credential shape. The secret values are the Claude token and the OTLP headers, each header value with and without its scheme, and a Base64 `user:password` credential decoded, whole and as the password alone. A `complete` outcome estimated above 250 changed lines is refused (above 400 when the owner approved the issue's size), because the prompt says such a change must be split. The trigger reads who last applied `size-approved` from the issue's events, adds a Size approval section to the input, and passes the approval to this step. Then it replaces the body with the spec and keeps the original request below it in a collapsed section, carried between rounds by the script. A failed run, a run that reaches its turn cap or a failed check leaves the body alone and posts a failure comment.
- **The spec App needs Issues read and write.** The action asks its token for issues write only.

## The holdout drafter

The `holdout-draft` action drafts an issue's holdout scenarios from its public spec and opens a PR with them. It runs in the private holdout repo, so a draft never passes through the public repo's Actions. Name the workflow `draft-holdouts.yml`, which is what the product's spec workflow starts:

```yaml
name: Draft holdouts
run-name: Draft holdouts for issue ${{ inputs.issue }}

on:
  workflow_dispatch:
    inputs:
      issue:
        description: The product issue's number.
        required: true
        type: string
      automatic:
        description: Set by the product's spec workflow. Leave it off to redraft approved scenarios.
        type: boolean
        default: false

permissions: {}

concurrency:
  group: draft-${{ inputs.issue }}
  cancel-in-progress: false

jobs:
  draft:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions:
      contents: write
      issues: write
      pull-requests: write
    steps:
      - uses: <owner>/harness-poc/actions/holdout-draft@v0.33.0
        with:
          product-repository: <owner>/<product repo>
          issue: ${{ inputs.issue }}
          automatic: ${{ inputs.automatic }}
          owner-user-ids: <your numeric user ID>
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          # and the otel- inputs and transcript-public-key, as for the spec agent

  # and a keep-transcript job that needs draft, as for the reviewer, with role: holdout-draft
```

- **Merging the PR approves the scenarios.** They're in `scenarios/issue-<N>.md`. Edit or delete any in the PR first. A redraft starts from the edited file, comments which scenarios it added, changed or removed, and fails rather than overwrite an edit made while the agent ran. Give a scenario you add by hand the full format, rule quote included, or the next redraft is refused.
- **Approved scenarios change only when the owner asks.** A run with `automatic` on does nothing once they're merged, even if the spec has changed since. Run the workflow by hand to redraft them.
- **Each scenario tests a rule in the public spec.** It must quote the rule, and `ci/holdout-draft.mjs` refuses a draft whose quote isn't in the spec. That proves the rule was published, not that the scenario follows from it, which is for the owner to judge. Rules the spec doesn't state are listed in the PR instead.
- **Five scenarios at most, or none with a reason,** which the owner approves in the same way.
- **The agent works as the spec agent does:** it reads the product checkout, writes only under `.factory/run/` and holds no GitHub token. Its instructions are `prompts/holdout-drafter.md`.
- **A failed or timed-out run opens an issue in the holdout repo** that mentions the owner, because an App starts most runs and nobody would be told.
- **The repo must allow Actions to create pull requests** (Settings, Actions, General). GitHub starts no workflow for a PR opened with the workflow's own token.

## The holdout tester

The `holdout-tests` action turns approved scenarios into tests and opens a second PR with them. It runs in the private holdout repo too, when the owner merges a change to an issue's scenarios:

```yaml
name: Write holdout tests

on:
  push:
    branches: [main]
    paths: ['scenarios/issue-*.md']
  workflow_dispatch:
    inputs:
      issue:
        description: The product issue's number.
        required: true
        type: string

permissions: {}

concurrency:
  group: write-holdout-tests-${{ inputs.issue || github.sha }}
  cancel-in-progress: false

jobs:
  write:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      actions: write
      contents: write
      issues: write
      pull-requests: write
    steps:
      - uses: <owner>/harness-poc/actions/holdout-tests@v0.33.0
        with:
          product-repository: <owner>/<product repo>
          issue: ${{ inputs.issue }}
          test-project: tests/<Product>.Holdouts
          owner-user-ids: <your numeric user ID>
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          # and the otel- inputs and transcript-public-key, as for the spec agent

  # and a keep-transcript job that needs write, as for the reviewer, with role: holdout-tests
```

- **Merging the PR approves the tests.** Until then the product's check fails for that issue. A change to the scenarios starts a new run, and the old tests stop counting as soon as it's merged.
- **The agent can write one file,** `Issue<N>Tests.cs` in the test project, and `ci/holdout-tests.mjs` puts only that file in the PR. The helpers the tests share are the owner's to change. The PR lists each scenario, or part of one, that the agent couldn't test. A `Not tested` comment the script can't read fails the run. A gap worded any other way isn't noticed, so read the tests as well as the list.
- **Every scenario has a test or a stated reason it has none,** which the PR lists. A name the public spec doesn't give is such a reason: the agent must not guess.
- **The agent compiles its tests but can't run them.** It builds in the same container as the implementer, so the private repo needs a `Dockerfile` with the pinned SDK image as its `build` stage, matching `global.json`.
- **The PR says how the tests did against the product's `main`.** The action starts `holdouts.yml` on the PR's branch with the inputs `request`, `sha`, `issue` and `report-pr`. With `report-pr` set, that workflow must run the issue's tests with a TRX logger, let them fail, and call `actions/holdout-report` in a job with pull-requests write. Most should fail, because the feature isn't built yet, and nothing blocks the merge.
- **After editing a tests PR by hand, start `holdouts.yml` on its branch** with the same inputs to run the edited tests. A push runs only the sign-in and helper tests. A rerun of the agent starts from your edits while the PR is open. Closing the PR discards them.
- **The first real proof of a test is the implementer's PR.** A test that fails at its first step on `main` shows nothing about its later steps.
- **A failed or timed-out run opens an issue in the holdout repo,** as for the drafter.

## The implementer

The `implementer.yml` reusable workflow runs one implementer run on an issue. A product calls it from one short job, and it runs four of its own, so the job that runs the agent never holds a key that can push, post or store:

| Job | What it does | Keys |
|---|---|---|
| `prepare` | the trigger check, the branch and the agent's input | none |
| `agent` | the agent, the tests and the checks on what they left | the Claude and telemetry tokens |
| `post` | checks the commits, then pushes, comments and removes `ready` | the implementer App's key |
| `keep-transcript` | moves the encrypted transcript to R2 | the transcript's private key and the R2 token |

```yaml
name: Implement
# The Trace workflow finds the issue by this name. Keep this exact form.
run-name: Implement issue ${{ github.event.issue.number }}

on:
  issues:
    types: [labeled]

permissions:
  contents: read
  issues: read

jobs:
  implement:
    # Only ready starts a job, so other labels never take a place in the queue below, where a newer
    # pending run replaces an older one.
    if: github.event.label.name == 'ready'
    concurrency:
      group: implement-${{ github.event.issue.number }}
      cancel-in-progress: false
    # The most any of its jobs asks for. With less, the run doesn't start.
    permissions:
      actions: write
      checks: read
      contents: read
      issues: read
      pull-requests: read
    uses: <owner>/harness-poc/.github/workflows/implementer.yml@v0.33.0
    with:
      owner-user-ids: <your numeric user ID>
      factory-app-slugs: <every factory App's slug, comma-separated>
      app-client-id: ${{ vars.IMPLEMENTER_APP_CLIENT_ID }}
      otel-endpoint: ${{ vars.GRAFANA_OTLP_ENDPOINT }}
      transcript-public-key: ${{ vars.TRANSCRIPT_PUBLIC_KEY }}
    secrets:
      app-private-key: ${{ secrets.IMPLEMENTER_APP_PRIVATE_KEY }}
      claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      otel-headers: ${{ secrets.GRAFANA_OTLP_HEADERS }}
      transcript-private-key: ${{ secrets.TRANSCRIPT_PRIVATE_KEY }}
      r2-endpoint: ${{ secrets.R2_ENDPOINT }}
      r2-bucket: ${{ secrets.R2_BUCKET_NAME }}
      r2-access-key-id: ${{ secrets.R2_ACCESS_KEY_ID }}
      r2-secret-access-key: ${{ secrets.R2_SECRET_ACCESS_KEY }}
```

- **Only the owner starts a run,** by applying `ready` to an issue the owner opened.
- **`ci/implement-handover.mjs` carries the work between the jobs.** The branch and the commits travel as git bundles in one-day artifacts. Everything from the agent's job is untrusted, its outputs included: the starting commit and the issue come from `prepare`, and `post` checks the bundle, runs `git fsck` and makes the only checks of the commits that count, on the commit it pushes. Before the work is uploaded, the agent's job looks for secrets in it, its own tokens included, and if it finds one it hands over no work. `post` looks again, by shape only, since it doesn't hold those tokens.
- **`post` runs however the agent's job ended,** so a timeout, a cancelled job or a failed check on what the agent left behind all get a comment on the issue.
- **To run it again, apply `ready` again.** Re-running only the agent's job does nothing, because it would skip the decision whether to run. "Re-run all jobs" works only on an implement run whose issue still has `ready`. Re-running only `post`, after it failed say, posts the same work again, within the day its artifact lasts.
- **The `implement` action is the old, single-job version.** It still works, so a product can move its pins first and its workflows after. Keep to that order: a `fix-trigger` older than v0.33.0 doesn't count `Fix / agent`, so its limit on attempts would stop working. The action will be removed.
- **`ci/branch-prep.mjs` prepares the branch.** It resumes `factory/issue-<issue>` and merges main in as a merge commit, or starts the branch from main. It commits the spec copy when it changed and writes `.factory/run/input.md`, which says whether the owner approved the size (`size-approved`, checked by the trigger), moving the implementer's stop from 380 to above 400. A conflict, an issue with no spec or two spec copies stops the run before the agent with a fixed comment. The product must ignore `.factory/run/`.
- **Two commits matter.** The main commit merged in is the trusted one: the hooks, the SDK image pin, the line count and the product's CLAUDE.md come from it. The commit after preparation is where the agent starts, and its commits must sit on top of it.
- **The agent builds only through `factory`,** a fixed script that `ci/factory-launcher.mjs` writes outside the checkout, first on the agent's PATH. Its allow rules are `IMPLEMENTER_ALLOWED_TOOLS` in that file, and a test keeps the workflow's list the same.
- **`ci/implement-integrity.mjs` checks what the agent and the test run left.** A changed git config, hook, info file, shallow list or alternates, or a build container still running, fails the agent's job before any later step runs host git, because a changed hook may already have run on the host. No work is handed over, and `post`, on a clean machine, says so on the issue and removes the `ready` that started the run.
- **The model and turn cap default to Sonnet 5.6 and 60,** as the design says. Every role's action or workflow names its model in full, because an alias such as `sonnet` can move to a new model when Claude Code is upgraded; `run-agent` itself leaves the model to its caller. Because the trusted commit is main, the Stop hook always builds and tests: the branch never equals main.
- **`ci/implement-plan.mjs` decides and `ci/implement-post.mjs` acts.** The plan checks the commits and the agent's outputs. The post step pushes, opens or updates the PR, comments and removes `ready`. The PR's draft state follows the latest run.
- **A `done` run's Scenarios list must cite tests that exist.** `ci/lib/scenario-citations.mjs` reads the PR description's Scenarios list, and every line must name in backticks, after its first ": ", at least one xUnit test method (`[Fact]` or `[Theory]`) in the committed head's C# files. A line with indented parts under it needn't cite one itself. A name that isn't a test method (a renamed test, a class), a line with no test, or no Scenarios list at all makes the PR a draft, and the comment names each line by number. The agent is told to run the same check on its worktree with `factory scenarios` before it ends; the plan step is there because it may not. It proves a cited test exists, not that its assertions prove the part: that is the reviewer's check. Known limit: Build stays green, so no fix run follows. When the tests exist, the owner corrects the description and marks the PR ready; re-applying `ready` reruns the implementer on finished work, so it is only for a part that has no test.
- **Every comment the post step writes ends with a run marker,** `<!-- factory-run kind=implement outcome=done head=<sha> -->`: the run's kind, its outcome (`failed` when it didn't end validly) and the commit it pushed (`none` when it pushed nothing, or when the post step failed after pushing, so the loop never acts on that commit). Only the comment's last line counts, and the plan step refuses an agent comment holding anything like a marker, so the agent can't forge one. The fix loop's trigger reads it to tell whether the implementer pushed the PR's head and ended `done`.
- **The implementer App needs Contents, Pull requests and Issues read and write.** `post` asks its token for exactly those.

## The fix loop

When Build fails on the implementer's own finished push, the fix workflow sends the implementer back to the branch with the failures as input, at most twice per `ready` and once per commit. Only the Build jobs named in `fix-jobs` loop back: a compile error, a failed test, coverage or mutation testing. A failure in any other job, such as the image build from a Dockerfile the agent can't touch, stops for the owner. The size, guardrail path, spec copy and suppression checks still stop for the owner, because their way through is usually an override.

```yaml
name: Fix
# A workflow_run job's own head is main's commit, so the run's name carries the PR's head for the
# trigger to count attempts by. Keep this exact form.
run-name: Fix ${{ github.event.workflow_run.head_branch }} at ${{ github.event.workflow_run.head_sha }}

on:
  workflow_run:
    workflows: [Build]
    types: [completed]

permissions:
  contents: read
  actions: read
  checks: read
  issues: read
  pull-requests: read

# One decision at a time per branch, so a second one sees the first run's Fix job. Never the
# implementer's group: every Build completion starts a run here, and a newly pending run cancels the
# one pending before it, which could be the owner's ready run.
concurrency:
  group: fix-${{ github.event.workflow_run.head_repository.full_name }}-${{ github.event.workflow_run.head_branch }}
  cancel-in-progress: false

jobs:
  decide:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    outputs:
      run: ${{ steps.decide.outputs.run }}
      issue: ${{ steps.decide.outputs.issue }}
      head: ${{ steps.decide.outputs.head }}
      notify: ${{ steps.decide.outputs.notify }}
      notice: ${{ steps.decide.outputs.notice }}
    steps:
      - id: decide
        uses: <owner>/harness-poc/actions/fix-trigger@v0.33.0
        with:
          owner-user-ids: <your numeric user ID>
          implementer-app-slug: <the implementer App's slug>
          # The Build jobs a fix run may take; a failure in any other (the image build, say) is yours.
          fix-jobs: Build, Mutation testing
          loop: ${{ vars.FACTORY_FIX_LOOP }}

  fix:
    # The trigger counts attempts by this name: the agent's job runs as "Fix / agent".
    name: Fix
    needs: decide
    if: needs.decide.outputs.run == 'true'
    # The implementer's own group, so a fix run and a ready run never work on the branch at once.
    concurrency:
      group: implement-${{ needs.decide.outputs.issue }}
      cancel-in-progress: false
    # The most any of its jobs asks for. With less, the run doesn't start.
    permissions:
      actions: write
      checks: read
      contents: read
      issues: read
      pull-requests: read
    uses: <owner>/harness-poc/.github/workflows/implementer.yml@v0.33.0
    with:
      mode: fix
      fix-issue: ${{ needs.decide.outputs.issue }}
      fix-head: ${{ needs.decide.outputs.head }}
      build-run-id: ${{ github.event.workflow_run.id }}
      build-run-attempt: ${{ github.event.workflow_run.run_attempt }}
      owner-user-ids: <your numeric user ID>
      factory-app-slugs: <every factory App's slug, comma-separated>
      app-client-id: ${{ vars.IMPLEMENTER_APP_CLIENT_ID }}
      otel-endpoint: ${{ vars.GRAFANA_OTLP_ENDPOINT }}
      transcript-public-key: ${{ vars.TRANSCRIPT_PUBLIC_KEY }}
    secrets:
      app-private-key: ${{ secrets.IMPLEMENTER_APP_PRIVATE_KEY }}
      claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
      otel-headers: ${{ secrets.GRAFANA_OTLP_HEADERS }}
      transcript-private-key: ${{ secrets.TRANSCRIPT_PRIVATE_KEY }}
      r2-endpoint: ${{ secrets.R2_ENDPOINT }}
      r2-bucket: ${{ secrets.R2_BUCKET_NAME }}
      r2-access-key-id: ${{ secrets.R2_ACCESS_KEY_ID }}
      r2-secret-access-key: ${{ secrets.R2_SECRET_ACCESS_KEY }}

  notice:
    # Not named Fix and outside the implementer's group: it posts a fixed comment and runs no agent.
    name: Notice
    needs: decide
    if: needs.decide.outputs.notify == 'true'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    steps:
      - uses: <owner>/harness-poc/actions/fix-notice@v0.33.0
        with:
          issue: ${{ needs.decide.outputs.issue }}
          head: ${{ needs.decide.outputs.head }}
          notice: ${{ needs.decide.outputs.notice }}
          build-run-id: ${{ github.event.workflow_run.id }}
          build-run-attempt: ${{ github.event.workflow_run.run_attempt }}
          app-client-id: ${{ vars.IMPLEMENTER_APP_CLIENT_ID }}
          app-private-key: ${{ secrets.IMPLEMENTER_APP_PRIVATE_KEY }}
```

- **`ci/fix-trigger.mjs` decides whether a failed Build starts a fix run**. It runs on `workflow_run`, so from main's copy of the workflow, and starts one only when Build failed on a pull request from `factory/issue-<n>` in the repo; the issue is open, the owner's, and without `ready`; its one open PR's head is the commit Build failed on; and the implementer App's latest run marker says it pushed that commit and ended `done`. Attempts are counted from the fix workflow's own runs since the owner last applied `ready`: every attempt of a job named `Fix / agent` (or `Fix`, from the old action) that a runner started, any conclusion, so one that posted nothing still counts, but re-running only another job, such as `keep-transcript`, doesn't. Nor does a run whose `Fix / agent` (or old `Fix`) job never started: Build passed, the trigger said no or, with `implementer.yml`, the second check said no or `prepare` stopped the run. No commit gets two, and an issue gets at most 2 until the owner re-applies `ready`. It fails closed when the runs list passes the 1,000 results the API returns. A `workflow_run` job's own head is main's commit, so the workflow must name each run `Fix <branch> at <PR head>`; it must also run the decision in a job before `Fix`, hold a concurrency group of its own per branch for the whole run, give the `Fix` job alone the implementer's group as well and have it check again that the issue hasn't got `ready` before it acts, and refuse a `Fix` job re-run on its own ("Re-run failed jobs" reuses the decision). The whole run must never hold the implementer's group: every Build completion starts one, and a newly pending run cancels the pending one before it, which could be the owner's `ready` run. `FACTORY_FIX_LOOP` is `on`, `off` or unset; anything else fails the run. Known limits: a Build that fails before the implementer's comment is posted starts nothing, and a flaky failure at a head that also passed still starts a fix run.
- **The fix job checks again before it acts** (`fix-trigger.mjs recheck`, in place of the `ready` trigger): it stops on any re-run of `prepare`, since "Re-run failed jobs" would reuse the decision; when the issue has `ready`, since the owner may have applied it while the job waited; when the PR has moved on from the commit Build failed on; and when the owner applied `ready` after Build failed, since that run may have gone first while the job waited. Then it runs as an implementer run does, resuming the branch and merging main in.
- **`ci/fix-input.mjs` writes a fix run's input** from the Build attempt that failed (not the latest, which a re-run may have changed): each failed job, its failed steps and its annotations, with failures chosen first across every job and warnings and notices only filling what's left of the cap (a failed test's message and line, an uncovered line, a surviving mutant), read through the API. The runner's own "Process completed with exit code" line is left out. The text, file paths included, is written by the branch's code and tests, so it is untrusted: every line break folds to " / " and control, zero-width and direction characters become spaces, so each annotation stays on one line; at most 40 annotations of 600 characters each, 16,000 characters in all, inside a fence longer than any backtick run in it, under a heading that says it is data, not instructions. GitHub keeps at most 10 error annotations per step and 50 per job, so the input says the list may be incomplete and points to `factory test`. It fails the job, posting nothing and leaving the PR as it is, when no job in that attempt failed, and fails closed when the attempt lists more jobs than one page holds.
- **The fix job appends that input to `.factory/run/input.md`** just after the preparation wrote it, before the agent runs. The implementer's prompt treats it as a lead, not instructions, and tells it never to weaken or delete a test, an assertion or a check to get past a failure.
- **Its comment ends with a `kind=fix` run marker,** so the next decision can tell a fix run's `done` from an implementer run's. A fix run that ends `done` with Build still failing is sent back once more if the cap allows; after that the PR waits for the owner, as a draft if its own tests failed.
- **A fix run whose plan pushes nothing leaves the PR's draft state as the implementer's run left it;** Build is red anyway. (A fix run whose plan step failed still drafts the PR.) If it ended `done` with no commits while the workflow's own build and tests pass on a clean tree, Build may have failed on GitHub's side, or in coverage or mutation testing, which the run doesn't check. It still fails, but its comment is the agent's, with a note to re-run the failed Build jobs and take over if they fail again, not to re-apply `ready` (which would rerun the implementer on finished work). Its marker says `outcome=failed head=none`, so a second failure at that head starts no fix run. Known limit: the run spends a full agent session finding that out; telling an infrastructure failure apart before starting one would save it.
- **When the loop stops on what would have been its turn, the owner is told.** If the cap is reached on the implementer's `done` push, or Build failed there in a job the loop doesn't take, the trigger sets `notify`, and the Notice job (`ci/fix-notice.mjs`) posts a fixed comment on the issue as the implementer App: over to you, with a link to the failed Build. Its last line is a notice marker naming the head, not a run marker, so the trigger's reading of the implementer's latest run doesn't change; the trigger posts no second notice for a head that has one. A failed post leaves none: the Notice job fails, and re-running Build retries. The notice is read only from a comment's last line, which on the agent's comment is always the post step's run marker, so the agent can't forge one to silence it; the plan step also refuses an agent comment holding any `<!-- factory-` marker. A `ready` applied between the decision and the Notice job can leave a notice that's already stale; it's fixed text, so that's noise, not harm.

## The reviewer

The `review` action reviews a factory PR against its issue's spec. It's in the advise phase: the findings go to the job summary and an artifact, never to the PR, so they can't anchor the owner's own review before the two are compared. It writes nothing to GitHub, so it needs no App yet.

```yaml
name: Review

on:
  pull_request:
    types: [opened, reopened, ready_for_review, synchronize]

permissions:
  contents: read
  issues: read

# The draft flag is in the group so a run skipped for a draft can't cancel a real review: the post step
# pushes and then marks the PR ready, and both events arrive together.
concurrency:
  group: review-${{ github.event.pull_request.number }}-${{ github.event.pull_request.draft }}
  cancel-in-progress: true

jobs:
  review:
    if: startsWith(github.head_ref, 'factory/issue-') && !github.event.pull_request.draft
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: <owner>/harness-poc/actions/review@v0.33.0
        with:
          owner-user-ids: <your numeric user ID>
          claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
          otel-endpoint: ${{ vars.GRAFANA_OTLP_ENDPOINT }}
          otel-headers: ${{ secrets.GRAFANA_OTLP_HEADERS }}
          transcript-public-key: ${{ vars.TRANSCRIPT_PUBLIC_KEY }}

  # The only job with the R2 token and the private key. It never runs an agent or checks anything out.
  keep-transcript:
    needs: review
    if: always() && needs.review.result != 'skipped'
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      actions: write # to delete the encrypted artifact
    steps:
      - uses: <owner>/harness-poc/actions/keep-transcript@v0.33.0
        with:
          role: reviewer
          private-key: ${{ secrets.TRANSCRIPT_PRIVATE_KEY }}
          r2-endpoint: ${{ secrets.R2_ENDPOINT }}
          r2-bucket: ${{ secrets.R2_BUCKET_NAME }}
          r2-access-key-id: ${{ secrets.R2_ACCESS_KEY_ID }}
          r2-secret-access-key: ${{ secrets.R2_SECRET_ACCESS_KEY }}
```

- **Only factory PRs are reviewed:** a `factory/issue-<n>` branch in this repo, not a draft, for an issue the owner opened. `ci/review-input.mjs` checks the event again, so a workflow without the job's `if` reviews nothing else, and fails a factory PR whose issue has no spec or wasn't opened by the owner. It refuses `pull_request_target`, which would otherwise review the target branch's last commit as if it were the PR.
- **The workflow file comes from the PR,** as on any `pull_request` event, and the job holds the Claude token. That is safe only while no factory App can change a workflow: the implementer App has no Workflows permission, and `.github/` is a guardrail path. Keep it so, because the veto phase will rest on it.
- **The change is the PR's merge commit against its first parent,** as for coverage. The checkout must be that merge commit, and the product's CLAUDE.md comes from the first parent. The run starts from the merge commit (`FACTORY_START_SHA`), so the Stop hook sees nothing changed and never builds the PR.
- **It judges against the issue's spec as it is now,** read from the API into `.factory/run/input.md`, never against the copy the implementer committed, and it doesn't get the PR's description. It starts from an empty `.factory/run/`, so the PR can't plant its findings.
- **Its instructions are `prompts/reviewer.md`.** It can read the checkout, run `git diff`, `git log` and `git show`, and write only under `.factory/run/`. It runs on Opus 5.6 at medium effort by default, with a cap of 40 turns. Before its findings it writes `working.md`: which test proves each part of the spec, and what it noticed but left out, with the reason.
- **`ci/review-post.mjs` checks the findings before keeping them:** only `review.md` beside the input, a plain file, holding nothing but numbered findings that open with a severity and an area in brackets, or exactly `No findings.`, and no secret value or credential shape, as for the spec agent. A failed or capped run, or a failed check, fails the job and keeps nothing. The artifact's `review.json` records the PR's head, base and merge commits, so the findings can be matched to the owner's review of the same head. The artifact also keeps `working.md`, for tuning the reviewer later, and expires after 90 days. If the working is missing, too long or holds a secret, the job warns and keeps the findings without it.
