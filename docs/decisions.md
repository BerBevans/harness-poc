# Software factory side project: decisions

Oct 16, 2026 · @Ben Evans

## Purpose

Learn to build a working, reliable software factory on a personal side project, then bring the approach to work as a central harness with per-repo rules. The side project runs outside work's security and compliance process, so nothing from work goes into it.

## Projects and sequence

Three projects, each used for real so usability bugs surface through use rather than only through tests.

| Order | Project | Stack | What it proves |
| --- | --- | --- | --- |
| 1 | To-do app | .NET with a server-rendered UI (Razor Pages, optionally htmx) | The core factory loop works on one stack, with daily real-world use |
| 2 | Slack triage bot: a new, centrally hosted version for multiple users in one workspace | .NET | The harness is not coupled to project 1 |
| 3 | React frontend | React with TypeScript in strict mode | Which harness parts are language-neutral and which are per-language |

The existing single-user bot acts as a test oracle for project 2: its behaviour feeds holdout scenarios, but its code stays out of the agent's reach.

## Repositories and tooling

A harness repo and a consumer repo exist from the first commit, all public on GitHub. The free plan only enforces branch protection on public repos, and keeping the harness public avoids authentication plumbing in every consumer. Work's Bitbucket and Jira setup is deliberately not mirrored.

| Concern | Central (harness repo) | Local override (product repo) |
| --- | --- | --- |
| Code rules | Off-the-shelf analysers, plus architecture tests for custom rules | `.editorconfig` severities |
| Build defaults | Shared `Directory.Build.props` | Repo-level props |
| Agent behaviour | Plugin marketplace with a harness plugin: hooks, skills, reviewer agent | `.claude/settings.json`, for my own sessions only (agent runs load no settings files), and a short CLAUDE.md map, which the harness passes to agent runs from the trusted commit; a run fails if any instruction file in the worktree differs from that commit |
| CI | Composite GitHub Actions | Inputs from the calling workflow |

Each consumer pins its harness version. The harness has its own tests, including a run against a sample consumer, and consumers upgrade deliberately rather than automatically.

**Agent identities.** Each agent role (spec, test, implementer, reviewer, security) has its own GitHub App with only the permissions its job needs. That allows code-owner review of agent PRs, keeps agent work distinguishable from mine in the metrics, and uses short-lived tokens. My own interactive sessions run under my identity. The reviewer has no App in the advise phase: it writes nothing to GitHub, and the workflow's own read-only token covers what it reads. Its App is created when the veto phase starts, rather than giving the workflow token write access. Proposed: from then it reports through a required status check, and its App merges in the merge phase.

**Hosting.** The to-do app runs on a small VPS costing a few pounds a month, behind Cloudflare Tunnel and Cloudflare Access. It opens no inbound ports. Access handles sign-in, so agents never write a sign-in flow or handle passwords or sessions. The app validates Access's signed token with the framework's standard handler, reads the email from it, and decides membership itself, so inviting people and assigning work stay in the repo. All Cloudflare services use a personal account.

## Intake and specs

GitHub Issues are the factory's intake. The spec author and the implementer are separate agents, so the implementer works to a target it did not set.

1. **Refine the spec in the issue with a spec agent.** I start a round by applying `needs-spec`, or by commenting on an issue that has it. The spec agent rewrites the issue body as the current spec: a summary, Given/When/Then acceptance criteria and numbered open questions, with my original request kept in a collapsed section. It then comments with what changed. Each comment of mine starts another round.
2. Every rule goes in the public spec. Only extra cases that test those rules are held back as holdouts, and they never go in the issue. When a round ends with the spec complete, a separate agent run in the private holdout repo drafts them.
3. **One issue, one PR.** The spec agent estimates the change's size. If it won't fit in about 250 changed lines, it proposes a split into smaller issues and stops, and I create them. The 400-line limit leaves room above that aim.
4. Apply the `ready` label as the Definition of Ready. It removes `needs-spec` and starts the implementer, either automatically through an Action or manually.
5. Before the implementer starts, the workflow commits the spec, the issue body above the original request, to `docs/specs/<issue>-<slug>.md`, so the spec and code merge in the same PR. A resumed run rewrites it from the current body, so answers written into the spec reach the repo. The issue stays the conversation; the repo is the record. The guardrail path check fails a PR from anyone not exempt if its factory branch doesn't hold exactly one copy matching the issue's current spec, or if it changes anything else under `docs/specs/`.

Only I can start a run. The workflow checks who applied the label or wrote the comment, as the override labels do.

## Ambiguity handling

The implementer behaves like a senior developer: it states its interpretation and assumptions for review instead of asking open-ended questions.

- **Interpretation is settled in the spec rounds.** The spec agent states its interpretation and numbered assumptions, so replies can be as short as "1 and 3 fine, 2 wrong: should be X". The implementer posts nothing while it runs; the workflow posts once it has exited.
- **Blocking assumptions** change user-visible behaviour, the data model or persistence, or are hard to reverse. The implementer ends the run as `blocked`, with numbered questions and a recommendation for each.
- **Non-blocking assumptions** are everything else. The implementer proceeds and records them in the PR and its closing comment.
- **Dependencies are checked first.** The implementer checks the code against the issue's "Depends on" issues (in its original request, passed to the implementer in its input) before anything else. If what it relies on isn't there, it ends `blocked` at once, names the dependency and commits nothing but the progress note. The prompt does this, not the workflow: a dependency marker with a trigger refusal was more machinery than one product needs.
- **A stop partway through** means committing work in progress and a progress note in `.factory/progress.md`, so the resumed run doesn't start from scratch.
- **Answers** are written back into the spec, not left only in the comment thread.
- **A change that outgrows its spec:** counted as the PR size check counts, above 300 changed lines the implementer carries on and says so in the PR. At 380 it stops as it would at a blocking assumption: it opens the PR as a draft, comments the count and what's left, and either the issue is split or I take the size override and finish the work by hand. The 20 lines below the 400 limit leave room for the last commit and test fixes. Specs still aim at 250, because estimates have come in low. To keep an issue whole instead, I apply `size-approved` to it: a spec may then be complete up to 400, with an honest estimate, and the implementer stops only above 400. A resumed run that starts past its stop makes the reductions the spec asks for before it counts again. The label counts only when I was the last to apply it, and it doesn't pass the PR size check: a PR above 400 still needs `size-override`. Before this label, a stopped run couldn't be resumed by the factory: a spec round had to call a 400-line change a split, and the resumed run stopped again at once.

Work resumes only when I re-apply the `ready` label. A reply comment alone doesn't restart it, because a clarification may take several rounds. **One exception, the fix loop:** when the Build checks fail on the implementer's own push after it ended `done`, the workflow sends it back with the failures as input, at most twice until I next apply `ready` and never twice on one commit. Attempts are counted from the fix workflow's own runs, so a run that crashed or posted nothing still counts. Only Build failures loop back (compile, tests, coverage, mutation); a failure anywhere else, such as the image build from a Dockerfile the implementer can't touch, and the size, guardrail path, spec copy and suppression checks still stop for me, because their way through is usually my override. A repo variable switches the loop off. **A `blocked` run is answered through the spec agent:** I reply to the questions and add `needs-spec`, the spec agent writes the answers into the spec, and then I put `ready` back. The spec stays the one place the decisions live. The trigger therefore accepts comments from every factory App, not only the role's own, so the spec agent sees the implementer's questions.

## Review and merge authority

Autonomy is earned in phases on measured evidence, not granted up front.

**Human code review.** Every review comment becomes a rule, lint, test or doc; if it can't be encoded, the reason is recorded. I reviewed the code myself at first. For now a reviewing subagent in my sessions reads each PR's diff and I approve every merge; the reviewer agent takes that over once it's built, and I step back from approving the code once comments per change trend towards zero.

**Reviewer agent.** It runs with fresh context and never sees the implementer's reasoning. Its authority grows in phases:

1. **Advise:** findings only, kept in the run's job summary and an artifact rather than on the PR, so they can't anchor my review. They're scored once my review is recorded. I approve merges. (Agreed.)
2. **Veto:** a rejection sends the work back to the implementer automatically; an approval still needs me to merge, and I spot-check a sample of approved changes. (Agreed.)
3. **Merge:** it can approve and merge, starting with docs, test-only changes and dependency bumps, then widening to features. (Agreed.)

The gate between phases is measured against findings, not PRs, over a rolling window. A finding counts when I accept it and someone other than the reviewer agent raised it: me, my reviewing subagent or my main session. I rarely write review comments myself now, so counting only mine would take months to reach the gate. Each accepted finding is scored as caught, partly caught or missed by the reviewer agent. A real finding only the reviewer raised doesn't count in the window, since it can never be a miss and would make the window easier to fill; it counts towards precision. Each of its findings I don't accept is a false positive. A significant miss is one about security, correctness, tests or backward compatibility. A partial catch of a significant finding counts as a significant miss, and so does one the reviewer caught but labelled a `nit`, since a nit reads as optional and could be skipped. Veto needs the last 30 accepted findings with no significant misses, and merge the last 60 with none, which bounds the significant-miss rate at about 5%. Any other miss, such as one about the spec, design or readability, is tracked as a miss rate but gates neither phase.

Noise gates the phases only where it costs something: a wrong `blocking` finding would send the work back to the implementer and spend a run, while a wrong nit costs me a moment. A blocking finding I don't accept, or one about something a check already decides (formatting, say), is a wrong blocking finding. Each phase also needs at most 2 of them in the reviewer runs behind its window: every scored run from the commit of the window's oldest finding onwards, including runs on commits that had no accepted findings. Precision, the share of the reviewer's findings that are real, is tracked alongside, and so are real findings labelled `blocking` that should have been `should-fix`; neither gates a phase. The scores are kept in a markdown log in the journal repo.

**Deleted and weakened tests.** The reviewer agent's instructions require it to check every deleted test and every removed or loosened assertion, and to flag any the PR doesn't justify. Coverage catches deletions that lose coverage in code the PR didn't touch. The reviewer catches the rest, such as a deleted test whose code another test still covers.

**PR size.** Aim for 200 changed lines; 300 is acceptable and 400 is a hard limit. The limit keeps a change small enough for its reviewer to hold whole; it was 300 while I reviewed the code myself. Above the limit, a PR needs an override label with a justification, for changes that are large but still easy to review. The goal is coherent, reviewable PRs, not one change chopped into pieces to pass the check.

Whitespace-only changes don't count towards the limit. The CI check accepts the override label only when I applied it, not an agent's App. The label is `size-override`. Only the generated files a .NET repo commits are left out of the count: `packages.lock.json`, and `*.Designer.cs` and `*ModelSnapshot.cs` inside a `Migrations/` folder. Everything else counts, docs included, because every excluded name is somewhere an agent could put bulk. The one other exclusion is the spec copy, `docs/specs/<issue>-<slug>.md` on a `factory/issue-<issue>` branch, and only while its content matches the issue's current spec exactly. The check reads the issue to compare. A copy that differs counts in full, so it can't hide bulk; without the exclusion a spec of about 80 lines would take a third of the budget.

**An override covers one diff.** Every override label (size, coverage and mutation) counts only with my approving review of the commit the check ran on. A label alone can't tie an override to a diff: an agent can push X, force-push back to A, wait for me to approve A, then fast-forward to X, and every time GitHub records for X comes before my approval. GitHub does record which commit a review approved, so a push leaves the approval behind. GitHub won't let me approve my own PR, so on a PR I opened from one of my own branches my label is enough, since the Apps can't push there; on a `factory/` branch, which the Apps can push to, it still needs a review. Judging staleness by the event being a push was rejected: a label event racing the label reset revived an old approval, and the reset couldn't rerun the check.

## Security scanning

Every public repo has GitHub's dependency scanning (Dependabot alerts and security updates) and secret scanning with push protection turned on. Both are free on public repos. Dependabot PRs go through the same checks and review phases as agent PRs.

## Package management

New packages are gated by policy and objective checks, not by the judgement of the agent that wants them.

- **The allowlist is `Directory.Packages.props`.** Central Package Management means a reference without a central version fails the build. The file is a guardrail: agents can't edit it, and must stop and comment instead.
- **Package source mapping** in `nuget.config` restricts packages to nuget.org, closing off dependency confusion. `nuget.config` is a guardrail too.
- **Lock files with locked-mode restores in CI** stop transitive dependencies changing unnoticed.
- **NuGet Audit** runs at restore and includes transitive packages; with warnings as errors, a known-vulnerable version fails the build.
- **New packages need me; version bumps don't.** A new package ID is a line in `Directory.Packages.props`, a guardrail file, so only my PRs and Dependabot's can add one, and Dependabot only bumps versions. Version overrides are off in the product's `Directory.Build.props`, and the suppression scan fails the known routes from other project files: a version on a reference, a `PackageVersion` or `PackageDownload` item, a versioned SDK, central management or restore settings, each also through a task's output in a target, a project reference or solution entry that isn't a `.csproj`, and the XML and MSBuild tricks found so far that would hide these from a line scan. A line scan can't follow everything MSBuild can compute, so a committed DLL with a `HintPath` reference, or a target that fetches a package itself (an `Exec` or `DownloadFile` task), is not caught; the review of every agent PR is the backstop there. A `package-approved` label was planned instead, but the guardrail already does the job, so it was never built.

The approval flow:

1. The implementer requests the package in an issue comment, giving the reason, the alternatives considered and why the framework isn't enough.
2. A separate security agent, with its own App, fresh context and a brief to find reasons not to add it, assembles an evidence pack from scripted facts: age, downloads and release history; publisher verification and prefix ownership; source repository activity and any recent change of owner; known vulnerabilities and licence; new transitive packages; and name similarity to popular packages.
3. I decide using a short rubric based on the evidence pack.

## Product and architecture

There is no product owner or architecture agent in the pipeline. An agent role is added only when the job needs independence or a different incentive, not just a different hat, because every handoff loses context.

- **One product session per project**, before the first ticket, produces a short product document: purpose, users, scope, non-goals and the quality bar. The spec agent reads it for every ticket.
- **One architecture session per project** produces `ARCHITECTURE.md`, a few ADRs, the empty project skeleton and NetArchTest rules in a `*.ArchitectureTests` project, all in one PR I open. The rules are gates; the documents are context. Architecture tests are guardrails, so the session writes them itself: I start it with `FACTORY_ARCHITECTURE_SESSION=1`, which lets the hook allow `*.ArchitectureTests` and nothing else. A factory run never gets the exemption, and the CI path check still fails any agent PR that touches them.
- **Escalation, not an agent, per ticket.** The spec agent flags any ticket that needs an architectural decision (a new dependency direction, new persistence, a new external integration or a new deployable) as a blocking assumption for me.
- **Product and architecture docs are human-owned** through CODEOWNERS: `docs/product.md`, `ARCHITECTURE.md` and the ADRs in `docs/adr/`.
- **Both sessions are skills in the harness plugin, not agent definitions.** They're interactive and run in my own session, so they're reusable for each project and transferable to work. They start thin and are refined after the to-do app's sessions.
- **New architecture sessions** are run when the React frontend arrives and before the Slack bot's integrations. Frequent escalations would signal that a standing design-review agent has earned its place.

**Sessions create backlog issues, never `ready` ones.** The product session ends by creating feature issues labelled `needs-spec`, each with its user-facing outcome, a link to the product document, a rough order and dependencies. The architecture session adds foundation issues only for work an agent may do. The project skeleton and architecture tests arrive in the session's own PR, and CI wiring is guardrail work done through the harness. Every issue then goes through spec refinement, which usually splits it to fit the PR size target, and only I apply `ready`.

**The first `ready` issue is a walking skeleton:** the thinnest end-to-end slice, built, tested, reviewed, merged and deployed to the VPS behind Cloudflare. It tests the whole factory before any real feature depends on it.

## Verification and feedback

Deterministic checks come first, agent judgement second, real use last, and every escaped bug improves one of them.

- **Compiler as first reviewer:** nullable reference types and warnings-as-errors in C#; strict mode in TypeScript.
- **Holdout scenarios:** the implementer never sees the scenarios it's judged on. While a feature is in progress, its scenarios live in a separate private repo that the product's agents can't read. They are drafted in Given/When/Then, I approve them by merging their PR, and a separate test agent makes them executable as black-box tests. Failure details go only to me; the implementer isn't told why a holdout failed. When the feature is deployed, a workflow moves its scenarios into the product repo's regression suite, so the private repo only holds scenarios for work in progress.
  - **Drafting runs in the private repo,** so the agent that writes the public spec never knows the hidden cases. It drafts about five at most, each quoting the public rule it tests, or says why none is worth holding back. I edit the draft and merge its PR, which approves the scenarios and starts the test agent. The test agent opens a second PR with the tests.
  - **The test agent writes one file,** the issue's tests, and the workflow enforces it. I own the helpers the tests share. Its PR lists any scenario it couldn't test, and how the tests do against `main`: most should fail, because the feature isn't built yet, so nothing there blocks the merge.
  - **The public spec names what people see on each page:** its address, labels, button text and messages. The tests are written before the page exists and find things by those names alone.
  - **Approved means merged to the private repo's `main`,** so no App may be able to write there. If the scenarios change, the old tests stop counting until new ones are merged.
  - **A run includes the sign-in tests and the PR's own issue's.** Until the workflow that moves shipped scenarios exists, a shipped issue's holdouts don't run again.
  - **Approved scenarios stay approved when the spec changes.** I ask for a redraft by hand when a change matters.
  - **A holdout failure starts nothing.** I read the private log and decide. A comment on the public issue restates the rule, never the hidden case. A case that has been revealed is spent, and is replaced.
  - **The product PR shows only pass or fail.** The check has been required since 2026-12-20, after six factory PRs passed it, with no bypass: if the private run breaks, factory PRs can't merge until I fix it or lift the rule. Applying `ready` before the holdouts are approved isn't refused, but the check fails.
- **Live regression suite:** black-box xUnit tests in the product repo. They reach the application only over HTTP and don't reference its projects, and they run against the built application with its dependencies in Testcontainers. CI runs the suite from the commit tagged `live`, not from the PR, so a PR can't weaken the tests that judge it. Only the deploy workflow moves the tag, under a tag ruleset. Each run uses the live flag states, plus each flag the PR changes flipped on its own. The PR's own black-box tests run against the same flag sets, so flipping a flag later doesn't break them. A behaviour change that isn't behind a flag fails the live-tag tests it contradicts, and passes only with a `regression-override` label that I applied. Before the first deploy there's no `live` tag, so the check passes with a message saying so. Tests use the database only as a last resort, because assertions on the schema break on legitimate migrations. The suite's folder is not a guardrail: weakening a test at HEAD only affects what runs after the change ships, the reviewer agent flags weakened tests, and the workflow that moves shipped holdouts needs to write there.
- **Mutation testing:** Stryker.NET, to prove the tests would catch a broken implementation.
- **Architecture tests:** NetArchTest.
- **UI checks:** the agent drives the app with Playwright for .NET.
- **Entropy control:** golden principles plus a recurring clean-up agent that opens small refactoring PRs.
- **Real use:** usability bugs found while using the app are filed as issues. Each is tagged either as a missing check (a new scenario or lint) or as a wrong spec.

## Metrics

These numbers are what will make the case for each step up in autonomy, at home and later at work.

| Metric | What it shows |
| --- | --- |
| Autonomy rate | Share of tasks reaching merge without my intervention |
| Escaped defects | Holdout or oracle failures after merge |
| Cost per merged change | Tokens or usage windows spent per change |
| Rework rate | Changes reverted or fixed in a later task |
| Review comments per change | When I can step back from code review |
| Blocking stops per issue | Spec quality |
| Reviewer recall and precision | Readiness for the veto and merge phases |
| Missing check versus wrong spec | Whether the weak point is the harness or the specs |

## Observability

The factory is observed in two layers, joined by one trace per issue. This is what produces the metrics above.

| Layer | What it covers | Source |
| --- | --- | --- |
| Agent telemetry | Sessions, tokens, cost, tool calls, commits, API errors | Claude Code's native OpenTelemetry export |
| Factory telemetry | Issue labelled, spec approved, each agent run, reviewer verdict, merge, holdout result, real-use bug | Spans emitted from the GitHub workflows |
| Diagnosis | Why a run failed | Session transcripts |

- **One trace per issue:** the workflow starts a trace when an issue gets `ready` and passes `TRACEPARENT` to every headless agent run (spec, test, implementer, reviewer, security), so each run is a child span. The issue number is also set through `OTEL_RESOURCE_ATTRIBUTES`.
- **Conventions:** factory attribute names are defined and enforced with OpenTelemetry Weaver.
- **Content stays redacted:** prompt and response content is left redacted, as it is by default.
- **Transcripts are stored privately,** compressed in a Cloudflare R2 bucket on a personal account and expired after 30 days by a lifecycle rule, never as workflow artifacts on a public repo. R2 has no write-only permission, so the upload token (Object Read & Write, scoped to the bucket) goes only to a step after the agent has exited, never to an agent. Diagnosing sessions read with a separate read-only token on my workstation. The holdout drafter's transcripts go to the same bucket, so an investigation has one place to look. They show the hidden cases, so no factory agent may ever read the bucket.
- **Backend:** Grafana Cloud's free tier, with 14-day retention, for operational telemetry, plus a local Grafana LGTM container for experimenting. Long-term history comes from GitHub for pipeline facts, and from a daily cost and token summary written to R2.
- **Agent telemetry comes first:** `run-agent` turns on Claude Code's OpenTelemetry export for every role, with the endpoint and headers as inputs, before the implementer runs for real. Metrics and events are on; prompts and tool content stay off. The workflow spans and the trace per issue follow.
- **Scope:** the minimum is the trace per issue, the resource attributes and private transcripts. Dashboards come once there is data, and observability does not delay the hooks.

## Harness hooks

**Guardrail files are human-owned.** Agents may not change `.editorconfig`, `.globalconfig` or `.runsettings` files at any depth, `Directory.Build.props`, `Directory.Build.targets`, `Directory.Packages.props`, `nuget.config`, `global.json`, the files MSBuild loads on its own (`Directory.Build.rsp`, `MSBuild.rsp`, `Directory.Solution.props` and `.targets`, `before.<sln>.targets` and `after.<sln>.targets`, and `<project>.user`), anything under an `obj` folder (MSBuild imports `obj/<project>.*.props` and `.targets` on its own), `.config/dotnet-tools.json`, Stryker configuration, container build files (`Dockerfile` and its variants, and `.dockerignore`), anything under `.github/`, `.claude/` or `deploy/`, agent instruction files (`CLAUDE.md`, `CLAUDE.local.md` and `AGENTS.md` at any depth, which Claude Code or other agent tools load on their own), user-level Claude settings and plugins under `~/.claude`, commands that change Claude's configuration, or architecture test projects (`*.ArchitectureTests`). Changes to them come only through the harness repo, as the one exception to the no-human rule. Enforcement is server-side: a required CI check fails any PR that touches them unless I or Dependabot opened it. CODEOWNERS, copied from the harness's `templates/CODEOWNERS.example`, makes me the owner of every path, with the guardrail paths and the product and architecture docs also listed by name. Code-owner review and one approval are required through a ruleset of its own, with me as a bypass actor for pull requests, so every PR but mine needs my approval, Dependabot's included. Without the catch-all, any App with pull request write could approve an agent's PR. My own PRs can still merge. This holds until the reviewer agent reaches its merge phase, when the catch-all has to narrow to let it approve what it may merge; that is why the guardrail paths and docs stay listed by name. A second human reviewer was rejected for now: they would need to know the harness and be available when needed, which is friction for little gain while I make every guardrail change myself. Exempting named people instead of listing agent Apps means a new App is checked by default. Dependabot is exempt because the versions it bumps live in guardrail files; the new-package check still catches packages it adds. The check runs on `pull_request_target`, so a PR can't edit the workflow that runs it, and it reads the changed files from the API without running the PR's code. The PreToolUse hooks are fast feedback that catches the obvious attempts early, not the enforcement. The hook's one exception is the architecture session's opt-in for `*.ArchitectureTests` (see "Product and architecture"). Container build files are guardrails because they decide what reaches production: the base image, the user the app runs as, and which projects go into the image, which keeps test code such as the stub token issuer out. `deploy/` holds the reference copy of the server setup (the Compose file, the deploy scripts and the sudo rule), which is installed on the server by hand and never by CI, so it changes only with my review.

**Suppressions are blocked too,** in code and in project files. In code that means `#pragma warning disable`, `#nullable disable`, `[SuppressMessage]`, `[UnconditionalSuppressMessage]`, `// Stryker disable`, skipped or explicit-only tests (`Skip =`, `Explicit = true`, `Assert.Skip`, `[Ignore]`), removing a `#pragma warning restore`, `#nullable restore` or `#nullable enable`, and marking code generated (`[GeneratedCode]`, `[CompilerGenerated]`), which analysers skip. It also means the attributes the coverage collector skips: `[ExcludeFromCodeCoverage]`, `[DebuggerNonUserCode]` and `[DebuggerHidden]`. Razor files count as code. In `.csproj` files it means adding `NoWarn`, `WarningsNotAsErrors` or `TreatWarningsAsErrors`, or `Nullable`, `AnalysisMode`, `AnalysisLevel`, `EnforceCodeStyleInBuild`, `RunAnalyzers*`, `WarningLevel`, `NuGetAudit*`, `CodeAnalysisRuleSet`, `RunSettingsFilePath` or `VSTestSetting` properties, or `<Compile>` items, which could compile a file the scan doesn't read as code. Changing an existing suppression counts as adding one, so it can't be widened in place; moving one so it covers more (a restore further down the same file, say) isn't caught. Files named like generated code are scanned too, since the agent chooses the name; `obj/` is a guardrail path instead. The only allowances are EF Core's `#pragma warning disable 612, 618` and `#nullable disable`, exactly those lines, in migration designer files and model snapshots, where EF Core writes them; the migration's own file gets `#nullable disable` too and must build without it. Roslyn also treats a file as generated by its name (`*.g.cs`, `*.Designer.cs` and the like) or an `<auto-generated>` header, and runs no analysers and no nullable warnings in it, so the product's root `.editorconfig` sets `generated_code = false` for all C#, and `true` again only for EF Core's migration designer files and model snapshots. An agent that thinks one is needed stops and comments on the issue, as it does for a blocking assumption.

**The Stop hook gives fast feedback only:** a build with analyser warnings as errors, unit tests and architecture tests. Mutation testing, holdouts and the PR size check run in CI only.

**No PowerShell or Windows programs in agent sessions.** All development is on Linux, so the guards deny the PowerShell tool, `pwsh`, `powershell` and `cmd` started from Bash by name (through wrappers, full paths and nested shells), and any Windows executable, with a message to use bash or node instead. The plugin guard does this from v0.15.14, and the workstation guard once its installed copy is updated by hand (the workstation README's install steps say where). Denying them removes the shells the bash parser can't read, which were the main source of text-level holes. A name check can be got round (WSL interop runs a Windows program under any name), so in WSL the control is the sandbox: a probe on Claude Code 2.1.332 showed no Windows program starts inside it, by name, by full path or as a renamed copy, and the workstation README's after-install checks repeat it whenever the sandbox settings or the Claude Code version move. In factory runs the role allow lists refuse these today; the guard becomes the first line once a role gets wider Bash. A nested `claude` is denied too, except `--version` and `--help`, since a nested run without `--plugin-dir` loads no guard; the plugin guard does this from v0.15.15.

**Every block says what to do instead.** Headless runs get `FACTORY_ISSUE` from the workflow, and a block tells the agent to comment on that issue and write a progress note. Without it, as in my own sessions, the block tells the agent to stop and explain to me.

**Formatting runs when the agent commits.** A PreToolUse hook on `git commit` runs whitespace and style formatting on the files being committed; if anything changed, it denies the commit and asks the agent to review and re-stage. The build remains the gate: IDE0055 and code-style rules fail it through `EnforceCodeStyleInBuild` and warnings as errors.

**Test projects follow a naming convention** so the Stop hook can tell fast tests from slow ones: `*.UnitTests` and `*.ArchitectureTests` run in the Stop hook; `*.IntegrationTests` and `*.UiTests` run in CI only. A CI check rejects test projects that don't match, and projects named like test projects that aren't. It knows which projects are test projects from MSBuild's `IsTestProject`, which the build-settings target records. Unit tests are sociable: they use the application's real classes and fake only its boundaries, such as the database, message brokers and HTTP clients. The code that talks to those boundaries lives in product projects named `*.Adapters`, and integration tests exercise it against real dependencies in Testcontainers.

**The progress note is the only way to stop on a red build.** An implementer that stops partway writes `.factory/progress.md` on the branch, with a status (`blocked: awaiting answer` or `paused: work in progress`) and where it got to. The Stop hook allows a stop if there are no changes since the last green run, if the checks pass, or if a valid progress note exists. Otherwise it refuses and tells the agent to fix the failures or write the note and explain the blocker. It never refuses twice in a row, so it can't loop, because CI still catches a red build. The required guardrail path check fails any PR, from anyone, that adds or changes anything under `.factory/`, the note and the run outputs alike, so a draft can hold paused work but never merge it. A resumed run reads the note and deletes it when it finishes.

## Analyser package

**Off-the-shelf analysers only to start**, with custom rules added later as review comments surface them. At work the order reverses, because existing house rules justify custom analysers from day one.

**Everything on, with deliberate opt-outs:** `AnalysisMode` set to `All`, `EnforceCodeStyleInBuild` and warnings as errors. Severities ship as a `.globalconfig` in the package, which each repo's own `.editorconfig` can override.

**Size and complexity limits are enabled explicitly,** not left to analyser defaults: files under 500 lines, methods under 50 lines and cognitive complexity under 15. They keep code small enough for agents to reason about within their context, and changes to them come through me like any other guardrail. They come from the Sonar analyser (`SonarAnalyzer.CSharp`), the only off-the-shelf one found that covers all three: S104, S138 and S3776, set to `error` in `.editorconfig` because Sonar leaves them off. The thresholds can't go in `.editorconfig`, so they live in the repo's `.github/SonarLint.xml`, which is a guardrail because it's under `.github/`. Sonar counts lines of code for the file limit, leaving out blank lines and comments, and doesn't apply the method limit to test projects. Meziantou's method-length rule, set in `.editorconfig`, was rejected because nothing off the shelf would then cover file length or cognitive complexity.

**First custom rule: strongly typed IDs.** In product code, a method parameter or property named `id`, or whose name ends in `Id`, must not be a primitive (`int`, `long`, `Guid` or `string`, nullable or not); the error tells the agent to use or create a type such as `TaskId`. Generated code is exempt. It's an architecture test in the product, not an analyser: agents get it before they stop, and there's nothing to publish. The cost is that it names the member rather than the line, shows nothing in the editor, and each product needs its own copy. If that stops being enough, the next step is an analyser project inside the product, before a public package. Primitives appear only inside the ID type and its converters, and each ID type gets only the support it needs: an EF Core value converter (in the adapters project) when it's stored, `IParsable` when a feature first takes it from a request, and a JSON converter when one is first serialised. The types are written by hand while there are only a few; a library such as Vogen is worth another look if their number grows. The rule has its own tests, with deliberately bad examples. The React project gets the equivalent as branded types enforced by a custom ESLint rule.

## CI actions

**Mutation testing gates every PR** on changed product code, using Stryker.NET, to build confidence in agent-written tests. It runs unit tests only, because integration tests are too slow to run per mutant, and it doesn't mutate `*.Adapters` projects. The harness chooses the files to mutate: every changed file in a core project, plus every file in a core project that a changed unit test project references. Stryker's own comparison with the target branch isn't used, because it ignores changes to tests, so a weakened assertion would pass. Whole files are scored, not changed lines, so touching a file means owning its score. That catches tests weakened elsewhere, and in an existing codebase it pushes poor tests to be fixed. Stryker only mutates a project that a test project references directly, so a core project that no unit test project references directly fails the check. The harness pins Stryker's version and passes its own settings, ignoring any configuration in the product repo. The check reads Stryker's JSON reports: a missing report fails, and a PR with no mutants in product code passes. Some mutants behave exactly like the original code, and `// Stryker disable` is a blocked suppression, so a score below the threshold passes when I applied the `mutation-override` label, as with PR size and coverage. Moving the check to a nightly run may be considered later; changing one test file mutates every core project its test project references.

**The mutation score threshold starts at 75%** on changed code and is raised as results allow.

**Coverage judges the lines a PR changes, and catches losses everywhere else.** Two groups are measured: product code from `*.UnitTests` only, and `*.Adapters` code from `*.IntegrationTests` only. Architecture and UI tests count towards neither. In each group, at least 90% of the lines the PR adds or changes must be covered, and 80% of their branches; the lines come from the PR's merge commit against its first parent, so changes merged meanwhile don't count. Separately, in every file unchanged since the target branch's latest successful build, each line and branch that build covered must still be covered, or the PR fails, naming each line. That catches a deleted or weakened test wherever the overall figure stands. The overall figure is reported, not gated. It started as a whole-codebase ratchet, which failed every feature PR: a one-line first commit set the baseline at 100%, so each new feature had to match the codebase's average to the decimal, and a ratchet's drop allowance means nothing on a small codebase. Known limits: a file the PR changed isn't loss-checked, so a test deleted alongside an edit to its code is left to the reviewer agent and, in core code, to the mutation gate, which scores changed files whole; a report says how many of a line's branches were covered, not which, so a swap from one branch to another isn't seen; and the repo must be checked out at the workspace root, at the PR's merge commit (actions/checkout's default), which the check asserts. Patch coverage overlaps the mutation gate for core code, where an uncovered line is a surviving mutant; its own value is in adapter code and in naming the lines. A baseline stored before per-line data skips the loss check with a warning until the target branch is built again. Deleting code that is well covered, or a change no test can reach, can fail either rule legitimately, so an override label is accepted only when I applied it, as with PR size. The label is `coverage-override`, separate from the PR size label, so approving one doesn't approve the other. A product project that no unit test loads, or an adapter project that no integration test loads, fails the build, because it would otherwise be left out of the figure rather than counted as 0%. An adapter project could become a place to hide logic from the mutation gate. Each product's architecture tests keep core code from referencing adapters, and the reviewer agent flags logic in an adapter. Each push stores its branch's figure, and a PR whose target branch has no stored figure, or only an expired one, fails. Code can't be left out of the figure. The attributes the collector skips are suppressions, run settings files are guardrails, and a project may not choose its own run settings. `[GeneratedCode]`, `[CompilerGenerated]` and `[DebuggerStepThrough]` are allowed, because the collector still measures that code.

**CI backstops every hook rule,** since hooks only match text and can be got round. Build settings are asserted by a target that CI imports last, from the pinned harness checkout, through `CustomAfterMicrosoftCommonTargets`. It fails if warnings-as-errors, nullable, `AnalysisMode` (overall or for any category) or code-style enforcement are weakened, analysers are switched off, a project chooses its own run settings, a project doesn't load the Sonar analyser or uses any `SonarLint.xml` but the repo's, a project takes rule severities from a file that isn't an `.editorconfig` or `.globalconfig`, or drops the root `.editorconfig`, or `NoWarn` holds anything beyond the SDK defaults, however the change was made. Exceptions for a product are rule severities in its `.editorconfig`, not `NoWarn`. Each project the target checks leaves a record, and CI fails if any project in the solution has none. Local builds don't run it; it moves into the build package when that exists. Test results fail the run unless every test ran and passed, judged from each test's own result in the TRX files: `dotnet test` reports a skipped test as a pass, and the TRX summary counters miss skips. A test project with no results fails too. A diff scan rejects suppressions in added lines, using the same rules as the hooks. It counts across the whole PR, so moving code with its suppression passes, and it exempts the same people as the path check. In project files it rejects the build properties outright, even when they switch a setting on, because they belong in the shared, human-owned `Directory.Build.props`. A path check rejects agent PRs that touch guardrail files, and any PR, from anyone, that commits a Claude Code `settings.local.json`, since its approved commands can hold secrets.

**Agent runs in CI use the harness's `run-agent` action,** which loads the plugin with `--plugin-dir` from the action's own copy of the harness, so the pinned tag is written once. A reusable workflow can't see which ref it was called at, so it would need the tag repeated as an input. A headless run ignores marketplaces declared in the repository and drops the plugin without any error. The action therefore fails any run whose startup event doesn't list the plugin as loaded. Runs authenticate with a `claude setup-token` OAuth token, so usage stays within the subscription, and they don't use `--bare`, because bare mode ignores that token.

**Agents work on files only.** An agent run holds no GitHub token: the checkout keeps no credentials, and the job's own token is read-only. The workflow builds the agent's input from the issue body and from comments by me and the factory Apps only, so nobody else's text reaches an agent. An agent run loads no settings files, so the product's `.claude/settings.json` shapes my own sessions but can't add hooks, environment values or allow rules to an agent's. The agent writes its results to files: the spec and a comment, or commits on a local branch with a PR description. Later steps check those files and do every GitHub write with the role's App token, which is created only after the agent has exited. They refuse to post output that contains a secret's value. Only one run per issue happens at a time.

**The implementer commits locally and the workflow pushes.** The agent commits in a checkout without credentials, so the format-on-commit hook runs and a stop partway is just a commit. After it exits, the workflow checks that the new commits sit only on top of the starting commit, with no rewritten history and no guardrail files, and only then creates the implementer App's token, pushes `factory/issue-<issue>`, opens or updates the PR and comments.

**Every run ends in one of four ways,** written by the agent to `.factory/run/outcome.json`, `pr.md` and `comment.md`, as the spec agent does:

- `done`: the PR is ready for review, and the comment summarises the change and the non-blocking assumptions.
- `blocked`: a draft PR, and the comment asks the questions with recommendations.
- `too-big`, at 380 changed lines (above 400 with `size-approved`): a draft PR, and the comment gives the count, what's done, what's left and a proposed split.
- No valid outcome, or the turn cap reached: a draft PR if there are commits, and a fixed failure comment written by the workflow.

`ready` is removed every time. On every ending but `done` the agent has committed `.factory/progress.md` for the resumed run. The workflow runs the tests once after the agent exits and turns a `done` with failing tests into a draft. When the PR already exists, its draft state follows the latest run both ways: a `done` with passing tests marks an earlier draft ready, and any other ending turns a ready PR back into a draft, so a draft always means the work isn't ready.

**A resumed run merges `main` in.** If `factory/issue-<issue>` exists, the workflow checks it out and merges `origin/main` into it as a merge commit, so nothing is rewritten and the "only on top" check uses the merged head as its base. A conflict stops the run before the agent starts, with the fixed failure comment. The agent reads `.factory/progress.md` and the current spec.

**The agent's code runs only in a container.** Compiled code gets past the text fence: a test could read `CLAUDE_CODE_OAUTH_TOKEN` from the environment or `/proc`. The implementer builds and tests only through a harness wrapper that runs `docker run --rm` on the SDK image pinned by digest to match `global.json`, with the repo mounted, no environment passed, no host `/proc`, and the network on for restore. `dotnet` itself is not an allowed command. Besides building and testing, the wrapper has two narrow verbs: `format` formats C# files (the format hook uses it in factory runs), and `ef-migration <Name>` scaffolds an EF Core migration. The agent gives only the files or the name. The projects and the migrations folder come from the product's `.config/factory.json`, a guardrail file that CI reads from the base commit. The workflow's own test run uses the same wrapper, and the App token is created only after it.

**Models and limits.** The spec agent and the implementer both use Sonnet. The spec agent is capped at 20 turns and the implementer at 60, and the job has a time limit. A run that reaches its cap stops as it would at a blocking assumption. The product workflow sets the model, so I can move one issue to Opus by hand.

## Constraints

- **Budget:** Claude Pro, not Max, and free tiers only. To fit that, keep tasks small, send routine jobs to a smaller model and run long loops after the usage allowance resets.  I small budget exists for paid tiers but must be justified.
- **Public repos:** no secrets anywhere, ever.
- **Employer anonymity:** my employer's name and identifying details never appear in anything public. The planned layers are:
  - a separate side-project environment with its own Claude config, git identity and noreply email;
  - a global git hook and a user-level PreToolUse hook, with the pattern list kept outside every repo;
  - a CI scan before any push, with the patterns stored as an Actions secret.
- **Intellectual property:** check the employment contract's IP and outside-work clauses, and get a written agreement before the pitch.

## Open questions

- [x] Add the veto phase between advise and merge? Agreed.
- [x] Value of N for the reviewer agent's gate? 30 accepted findings for veto, 60 for merge, no significant misses and at most 2 wrong blocking findings.
- [x] A PR size limit? 200 target, 400 hard limit (300 until December 2026), override label.
- [x] Counting rules for the size check? Whitespace excluded; only I can apply the override.
- [x] Where holdout scenarios live? A private repo. A drafting run writes them, and a separate test agent writes their tests.
- [x] What resumes a stopped implementer? Re-applying `ready`.
- [x] Where the to-do app is hosted? A small VPS behind Cloudflare Tunnel and Access.
- [x] Which telemetry backend, and where transcripts are stored? Grafana Cloud free tier; transcripts in R2.
- [x] What each first harness component does? See the hooks, analyser and workflow sections.
- [x] Deleted tests? No dedicated check. Coverage's loss check and the reviewer agent cover it. A list of test names was rejected because names change and a test can be weakened without being deleted.
- [ ] Day 2: stop the line when main is broken, with a fix-the-line exception.
- [ ] Claude Code plans to make `--bare` the default for `-p`. If that happens without a way to opt out, how do CI runs authenticate within the subscription?
