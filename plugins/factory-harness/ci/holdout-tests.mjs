// Turns a product issue's approved holdout scenarios into tests, in the private holdout repo. `prepare`
// writes the agent's input, then `post` checks the one test file the agent may write, puts it in a PR
// and starts a holdout run that reports on it. Only that file is ever read back, so nothing else the
// agent left can reach the PR. Merging the PR approves the tests.
//
// Usage: node holdout-tests.mjs prepare|post <run folder> <state file>, from the holdout repo's checkout
// The state file carries what prepare read to post, as lib/holdout-handover.mjs says. Keep it where the
// agent can't write. In a job of its own, post reads the test file from the run folder, and STATE_HASH
// says so.
// Environment: as lib/holdout-repo.mjs says, with contents, pull requests and actions write; for
// prepare, ISSUE_NUMBER (empty on a push, where the changed scenarios file names it), TEST_PROJECT,
// GITHUB_EVENT_PATH and GITHUB_OUTPUT, which gets run=true|false, issue, file and state-hash; for post,
// AGENT_OUTCOME, BUILD_OUTCOME, PRODUCT_COMMIT, GITHUB_RUN_ID and SECRET_VALUES, as for spec-post.mjs, and
// in a job of its own STATE_HASH and WITHHELD.

import fs from 'node:fs';
import path from 'node:path';
import { blobSha, hasNoHoldouts, scenariosPath, testClass, testPath, versionMark } from './lib/holdout-files.mjs';
import { readState, saveState, startNewBranch } from './lib/holdout-handover.mjs';
import { BASE, holdoutRepo, issueNumber, readSpec } from './lib/holdout-repo.mjs';
import { annotation, runIfMain } from './lib/pull-request.mjs';
import { readUntrusted } from './lib/untrusted-file.mjs';
import { findSecrets, knownSecrets } from './spec-post.mjs';

const MAX_TEXT = 60000;
const branchFor = issue => `tests/issue-${issue}`;

/** The issue whose scenarios a push changed, or null. Throws when it changed more than one. */
async function changedIssue(repo, { before, after }) {
  const { files } = await repo.get(`compare/${before}...${after}`);
  const issues = files.filter(file => file.status !== 'removed').flatMap(file => /^scenarios\/issue-(\d+)\.md$/.exec(file.filename)?.[1] ?? []);
  if (issues.length > 1) throw new Error(`The push changed the scenarios for issues ${issues.join(', ')}. Run the workflow by hand for each.`);
  return issues[0] ?? null;
}

const buildInput = ({ issue, title, spec, scenarios, file }) => [
  `# Product issue #${issue}: ${title}`, '',
  `- Your test file: \`${file}\`, with the class \`${testClass(issue)}\`. ${fs.existsSync(file) ? 'It exists already: update it.' : 'It doesn\'t exist yet.'}`,
  `- The build command: \`factory build ${path.posix.dirname(file)}\``,
  '- The product\'s code, as it is before this change: `product/`', '',
  '## The approved scenarios', '', scenarios.trim(), '', '## The public spec', '', spec.trim(), '',
].join('\n');

/** Resolves to { passed, lines, run }, and writes the action's outputs. */
export async function prepare({ dir, stateFile, env, fetchImpl = fetch, readEvent = file => JSON.parse(fs.readFileSync(file, 'utf8')) }) {
  const output = text => env.GITHUB_OUTPUT && fs.appendFileSync(env.GITHUB_OUTPUT, text);
  const skip = line => {
    output('run=false\n');
    return { passed: true, run: false, lines: [line] };
  };
  const repo = holdoutRepo({ env, fetchImpl });
  const wanted = env.ISSUE_NUMBER || await changedIssue(repo, readEvent(env.GITHUB_EVENT_PATH));
  if (wanted === null) return skip('The push changed no scenarios that still exist.');
  const issue = issueNumber(wanted);
  if (!env.TEST_PROJECT) throw new Error('TEST_PROJECT is empty.');
  if (!fs.existsSync(scenariosPath(issue))) throw new Error(`Issue ${issue} has no approved scenarios: ${scenariosPath(issue)} isn't on ${BASE}.`);
  const scenarios = fs.readFileSync(scenariosPath(issue), 'utf8');
  if (hasNoHoldouts(scenarios)) return skip(`The owner approved having no holdouts for issue ${issue}, so there are no tests to write.`);

  const { title, spec } = await readSpec({ env, issue, fetchImpl });
  const file = testPath(env.TEST_PROJECT, issue);
  const pr = await repo.openPr(branchFor(issue));
  const current = await repo.getOrNull(`contents/${file}?ref=${pr ? branchFor(issue) : BASE}`);
  // An open PR's file, with any edits the owner made, is where the agent starts.
  if (current) fs.writeFileSync(file, Buffer.from(current.content, 'base64'));
  const stateHash = saveState(stateFile, { issue, scenarios, file, fileSha: current?.sha ?? null, pr: pr?.number ?? null });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'input.md'), buildInput({ issue, title, spec, scenarios, file }));
  output(`run=true\nissue=${issue}\nfile=${file}\nstate-hash=${stateHash}\n`);
  return { passed: true, run: true, stateHash, lines: [`Writing the tests for issue ${issue}.`] };
}

const numbers = (text, pattern) => [...new Set([...text.matchAll(pattern)].map(match => match[1]))];
/** The "Not tested" lines. One may name the part of a scenario it means: "scenario 3, the second member: why". */
export const untestedScenarios = text =>
  [...text.matchAll(/^\s*\/\/ Not tested: scenario (\d+)(?:, ([^:\n]+))?: (\S.*)$/gm)]
    .map(([, number, part, reason]) => ({ number, part, reason: reason.trim() }));

/** What's wrong with the test file, or null. Every scenario must have a test or a reason it has none. */
export function testProblem(text, { issue, scenarios }) {
  const live = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  if (!/^namespace [\w.]+;/m.test(live) || !new RegExp(`\\bclass ${testClass(issue)}\\b`).test(live)) {
    return `it has no class ${testClass(issue)} in a namespace, so a holdout run wouldn't find its tests`;
  }
  // A holdout run picks tests by this class's name, so one in another class, nested or not, would never run.
  if (numbers(live, /\bclass\s+([A-Za-z_]\w*)/g).length > 1) return 'it declares more than one class, and a holdout run includes only the issue\'s own';
  if (/\bSkip\w*\s*=/.test(live)) return 'it skips a test';
  const wanted = numbers(scenarios, /^### (\d+)\. /gm);
  const tested = numbers(live, /\[Trait\("Scenario", "(\d+)"\)\]/g);
  const untested = untestedScenarios(text);
  const named = [...tested, ...untested.map(({ number }) => number)];
  const unknown = named.filter(number => !wanted.includes(number));
  if (unknown.length > 0) return `it names scenarios that don't exist: ${unknown.join(', ')}`;
  // A line about one part doesn't excuse the rest of its scenario.
  const covered = [...tested, ...untested.filter(({ part }) => !part).map(({ number }) => number)];
  const missing = wanted.filter(number => !covered.includes(number));
  if ((text.match(/\/\/\s*not tested\b/gi) ?? []).length > untested.length) {
    return 'a "Not tested" comment isn\'t written as "// Not tested: scenario 3: the reason", so the PR would leave it out';
  }
  if (missing.length > 0) return `it has no test for scenario ${missing.join(', ')}, and no reason why`;
  if (tested.length === 0) return `no scenario could be tested:\n${untested.map(({ number, reason }) => `${number}: ${reason}`).join('\n')}`;
  return null;
}

const prBody = ({ issue, scenarios, product, commit, untested }) => [
  `Tests for the holdout scenarios of \`${product}\` issue ${issue}. Merging this approves them.`, '',
  `They were written from [the approved scenarios](../blob/${BASE}/${scenariosPath(issue)}), \`${blobSha(scenarios).slice(0, 7)}\`, and compile. A comment will say how they do against the product's \`main\` (\`${commit.slice(0, 7)}\`).`, '',
  '## Not tested', '',
  ...(untested.length > 0 ? untested.map(({ number, part, reason }) => `- **Scenario ${number}${part ? `, ${part}` : ''}:** ${reason}`) : ['None.']), '',
].join('\n');

/** Checks the test file, commits it to its PR and starts the run that reports on it. */
export async function post({ dir, stateFile, env, fetchImpl = fetch }) {
  const failed = problem => ({ passed: false, lines: [annotation(null, `No tests were posted: ${problem}.`)] });
  const { problem: lost, state } = readState(stateFile, env);
  if (lost) return failed(lost);
  if (env.BUILD_OUTCOME !== 'success') return failed('the tests don\'t compile');
  const { issue, scenarios, file, fileSha, pr } = state;
  let source;
  try {
    source = env.STATE_HASH === undefined ? readUntrusted('.', file) : readUntrusted(dir, path.basename(file));
  } catch {
    return failed('the agent wrote no test file, or one that isn\'t a plain file of a sensible size');
  }
  const written = source.replace(/^\uFEFF/, '').replace(/^\/\/ Written from scenarios\/.*\r?\n/, '');
  if (written.length > MAX_TEXT) return failed('the test file is too long');
  const secrets = findSecrets(written, knownSecrets(env.SECRET_VALUES));
  if (secrets.length > 0) return failed(`the test file looked like it held ${[...new Set(secrets)].join(' and ')}`);
  const problem = testProblem(written, { issue, scenarios });
  if (problem) return failed(problem);

  const text = `${versionMark(issue, blobSha(scenarios))}\n${written}`;
  const changed = blobSha(text) !== fileSha;
  if (!changed && !pr) return { passed: true, lines: ['The approved tests already fit the scenarios, so there is nothing to change.'] };
  const repo = holdoutRepo({ env, fetchImpl });
  const branch = branchFor(issue);
  const body = prBody({ issue, scenarios, product: env.PRODUCT_REPOSITORY, commit: env.PRODUCT_COMMIT, untested: untestedScenarios(written) });
  if (pr) {
    if ((await repo.get(`pulls/${pr}`)).state !== 'open') return failed(`PR #${pr} was merged or closed while the agent ran`);
    // The branch may predate the scenarios now on main, and the holdout run checks the two match.
    await repo.send('POST', 'merges', { base: branch, head: BASE });
  } else {
    const unsafe = await startNewBranch(repo, branch);
    if (unsafe) return failed(unsafe);
  }
  if (changed) {
    // With the old file's sha, GitHub refuses the write if the owner edited it while the agent ran.
    await repo.send('PUT', `contents/${file}`, {
      message: `${fileSha ? 'Update' : 'Write'} the holdout tests for issue ${issue}`,
      content: Buffer.from(text).toString('base64'), branch, ...(fileSha ? { sha: fileSha } : {}),
    });
  }
  if (pr) await repo.send('PATCH', `pulls/${pr}`, { body });
  const number = pr ?? await repo.openNewPr({ title: `Holdout tests for issue ${issue}`, branch, body });
  // GitHub starts no checks for a PR opened with the workflow's own token, but it does allow a dispatch.
  await repo.send('POST', 'actions/workflows/holdouts.yml/dispatches', {
    ref: branch,
    inputs: { request: `tests-issue-${issue}-${env.GITHUB_RUN_ID}`, sha: env.PRODUCT_COMMIT, issue: String(issue), 'report-pr': String(number) },
  });
  return { passed: true, lines: [`${pr ? 'Updated' : 'Opened'} PR #${number}, and started its run.`] };
}

await runIfMain(import.meta.url, async env => {
  const [mode, dir, stateFile] = process.argv.slice(2);
  if (!['prepare', 'post'].includes(mode) || !dir || !stateFile) throw new Error('Usage: holdout-tests.mjs prepare|post <run folder> <state file>');
  return mode === 'post' ? post({ dir, stateFile, env }) : prepare({ dir, stateFile, env });
});
