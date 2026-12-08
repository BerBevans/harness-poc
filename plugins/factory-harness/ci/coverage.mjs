// The coverage check, on two groups: core code measured from unit tests, and *.Adapters projects
// measured from integration tests. Each group has two rules:
// - Patch coverage: of the lines the PR adds or changes that the group measures, at least 90% must be
//   covered, and 80% of their branches. The lines come from the PR's merge commit against its first
//   parent, so changes merged to the target branch meanwhile don't count.
// - No loss: in a file the PR leaves untouched since the target branch's baseline, every line and
//   branch the baseline covered must still be covered. This is what catches a deleted or weakened test.
// The overall figure is reported, not gated. Runs of the build workflow on the target branch store
// their figure, per line, as an artifact; a PR run downloads it.
//
// Usage:
//   node coverage.mjs measure <build-settings report folder> <test results folder> <figure file>
//   node coverage.mjs find-baseline    (on pull_request; writes run-id to GITHUB_OUTPUT)
//   node coverage.mjs compare <figure file> <baseline figure file>    (on pull_request)
//
// Deleting well-covered code, or a change no test can reach, can fail either rule legitimately, so a
// failure passes when the coverage-override label is on the PR and someone in OVERRIDE_USER_IDS applied it.

import fs from 'node:fs';
import path from 'node:path';
import { readRecords } from './build-settings-report.mjs';
import { changedLines, fetchChangedFiles, touchedPaths } from './lib/compare-diff.mjs';
import { projectName } from './run-tests.mjs';
import { applyOverride } from './lib/override-label.mjs';
import { annotation, getJson, parseUserIds, runIfMain } from './lib/pull-request.mjs';

export const BASELINE_ARTIFACT = 'coverage-baseline';
export const OVERRIDE_LABEL = 'coverage-override';
// A figure without this format has no per-line data, so there's nothing to check losses against.
export const FORMAT = 2;
export const PATCH_TARGET = { lines: 90, branches: 80 };
// Annotations past this many per kind are counted, not listed, to keep the log readable.
const MAX_ANNOTATIONS = 50;

const PATCH_FIX =
  'Add tests that reach the lines this PR adds or changes, or remove code no test can reach. ' +
  "Don't exclude code from coverage.";
const LOSS_FIX =
  'Code the PR didn\'t touch lost coverage: restore any test you deleted or weakened. Code that is ' +
  'no longer measured has been left out of coverage, or its test project no longer loads it.';
const UNMEASURED_FIX =
  "No test of the right kind loads these projects, so their code isn't measured at all, not even as 0%. " +
  'Core code counts only unit tests, and *.Adapters projects count only integration tests; architecture ' +
  'and UI tests count towards neither. Add tests of the right kind that use these projects.';

// Core code is measured from unit tests, which fake the application's boundaries. The code that
// talks to those boundaries lives in *.Adapters projects, measured from integration tests.
export const isAdapters = record => /\.Adapters$/.test(projectName(record));
export const GROUPS = [
  { key: 'core', label: 'Core code', testSuffix: '.UnitTests', testKind: 'unit test', isMember: record => !isAdapters(record) },
  { key: 'adapters', label: 'Adapter code', testSuffix: '.IntegrationTests', testKind: 'integration test', isMember: isAdapters },
];

const attributes = tag => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, n, v]) => [n, v]));

/** The assembly names (lower case) a Cobertura report has a package for. */
export const reportedAssemblies = xml =>
  [...xml.matchAll(/<package\s[^>]*>/g)].map(([tag]) => (attributes(tag).name ?? '').toLowerCase());

/**
 * Every line in a Cobertura report, from the packages named in `assemblies` (lower case), as
 * { file, line, hits, branchesCovered, branches }. Reads each class's own line list, not the
 * per-method copies of it.
 */
export function parseCobertura(xml, assemblies) {
  const lines = [];
  for (const [, packageTag, packageBody] of xml.matchAll(/(<package\s[^>]*>)([\s\S]*?)<\/package>/g)) {
    if (!assemblies.has((attributes(packageTag).name ?? '').toLowerCase())) continue;
    for (const [, classTag, classBody] of packageBody.matchAll(/(<class\s[^>]*>)([\s\S]*?)<\/class>/g)) {
      const file = attributes(classTag).filename ?? '';
      const ownLines = classBody.replace(/<methods>[\s\S]*?<\/methods>/, '');
      for (const [tag] of ownLines.matchAll(/<line\s[^>]*>/g)) {
        const line = attributes(tag);
        const [, covered = 0, total = 0] = /\((\d+)\/(\d+)\)/.exec(line['condition-coverage'] ?? '') ?? [];
        lines.push({ file, line: Number(line.number), hits: Number(line.hits), branchesCovered: Number(covered), branches: Number(total) });
      }
    }
  }
  return lines;
}

/** A report's file path relative to the repo root, with / separators. Throws for a path outside it. */
export function repoPath(file, root) {
  const relative = path.relative(root, path.resolve(root, file));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`A coverage report names ${file}, outside the repo at ${root}.`);
  }
  return relative.split(path.sep).join('/');
}

/**
 * Merges lines from every report into one figure, with totals and each line as [covered (0 or 1),
 * branches covered, branches] by file and line number. A line is covered if any test project
 * covered it. A report only says how many of a line's branches were covered, not which, so a
 * line's branch count is the best any one report managed. That understates coverage when two
 * projects cover different branches of a line, but it does so the same way for the PR and the
 * baseline.
 */
export function figure(lines) {
  const byLine = new Map();
  for (const entry of lines) {
    const key = `${entry.file}\n${entry.line}`;
    const seen = byLine.get(key);
    byLine.set(key, seen ? {
      ...seen,
      hits: Math.max(seen.hits, entry.hits),
      branchesCovered: Math.max(seen.branchesCovered, entry.branchesCovered),
      branches: Math.max(seen.branches, entry.branches),
    } : entry);
  }
  const merged = [...byLine.values()];
  const files = {};
  for (const l of merged) (files[l.file] ??= {})[l.line] = [l.hits > 0 ? 1 : 0, l.branchesCovered, l.branches];
  return {
    lines: { covered: merged.filter(l => l.hits > 0).length, valid: merged.length },
    branches: { covered: merged.reduce((sum, l) => sum + l.branchesCovered, 0), valid: merged.reduce((sum, l) => sum + l.branches, 0) },
    files,
  };
}

/** A percentage; code with no branches counts as fully branch-covered. */
export const rate = ({ covered, valid }) => (valid === 0 ? 100 : (covered / valid) * 100);

const describe = f => `line ${rate(f.lines).toFixed(2)}% (${f.lines.covered}/${f.lines.valid}), ` +
  `branch ${rate(f.branches).toFixed(2)}% (${f.branches.covered}/${f.branches.valid})`;

// The Cobertura reports in one test project's results folder. Throws if there are none, since a
// test project that ran must have produced one.
function readReports(results, testRecord) {
  const folder = path.join(results, projectName(testRecord));
  const names = fs.existsSync(folder)
    ? fs.readdirSync(folder, { recursive: true }).filter(name => name.endsWith('.cobertura.xml')) : [];
  if (names.length === 0) throw new Error(`No coverage report for ${projectName(testRecord)} under ${folder}.`);
  return names.map(name => fs.readFileSync(path.join(folder, name), 'utf8'));
}

/**
 * Measures each group's coverage from its own kind of test project, as run-tests.mjs lays the
 * results out. Returns the figure, stamped with its format, with null for a group that has no
 * projects, and the projects no test of the right kind loaded: a project no test loads is left out
 * of the reports, not counted as 0%, so adding an untested project would otherwise leave the figure
 * alone.
 */
export function measure({ records, results, root }) {
  const product = records.filter(r => !r.isTestProject);
  if (product.length === 0) throw new Error('No build-settings records for product projects, so there is nothing to measure.');
  const figures = { format: FORMAT };
  const unmeasured = [];
  for (const group of GROUPS) {
    const members = product.filter(group.isMember);
    if (members.length === 0) {
      figures[group.key] = null;
      continue;
    }
    const reports = records.filter(r => r.isTestProject && projectName(r).endsWith(group.testSuffix))
      .flatMap(r => readReports(results, r));
    const reported = new Set(reports.flatMap(reportedAssemblies));
    unmeasured.push(...members.filter(r => !reported.has(r.assemblyName.toLowerCase())).map(r => ({ ...r, group })));
    const assemblies = new Set(members.map(r => r.assemblyName.toLowerCase()));
    figures[group.key] = figure(reports.flatMap(xml => parseCobertura(xml, assemblies)).map(l => ({ ...l, file: repoPath(l.file, root) })));
  }
  return { figure: figures, unmeasured };
}

/** Fails for each project no test of the right kind loaded. Returns { passed, lines } or null. */
export function unmeasuredResult(unmeasured) {
  if (unmeasured.length === 0) return null;
  return {
    passed: false,
    lines: [
      ...unmeasured.map(r => annotation(path.relative(process.cwd(), r.path), `${projectName(r)} has no coverage: no ${r.group.testKind} loads it.`)),
      UNMEASURED_FIX,
    ],
  };
}

/** A one-line description of a measured figure, for the log. */
export const describeFigure = figures => GROUPS.filter(g => figures[g.key])
  .map(g => `${g.label}: ${describe(figures[g.key])}`).join('; ');

// The covered state of each of a group's lines that the PR added or changed, with the totals.
function patchCoverage(files, lines) {
  const totals = { lines: { covered: 0, valid: 0 }, branches: { covered: 0, valid: 0 } };
  const short = [];
  for (const [file, added] of lines) {
    const measured = files[file];
    if (!measured) continue;
    for (const line of [...added].sort((a, b) => a - b)) {
      if (!measured[line]) continue;
      const [covered, branchesCovered, branches] = measured[line];
      totals.lines.valid++;
      totals.lines.covered += covered;
      totals.branches.valid += branches;
      totals.branches.covered += branchesCovered;
      if (!covered) short.push({ file, line, message: 'This changed line isn\'t covered.' });
      else if (branchesCovered < branches) short.push({ file, line, message: `${branchesCovered} of ${branches} branches on this changed line are covered.` });
    }
  }
  return { totals, short };
}

// The lines the baseline covered, in files the PR didn't touch, that are now uncovered or unmeasured.
function lostCoverage(before, now, touched) {
  const lost = [];
  for (const [file, lines] of Object.entries(before)) {
    if (touched.has(file)) continue;
    for (const [number, [covered, branchesCovered]] of Object.entries(lines)) {
      if (!covered && branchesCovered === 0) continue;
      const line = Number(number);
      const current = now[file]?.[line];
      if (!current) lost.push({ file, line, message: 'Covered on the target branch, and no longer measured.' });
      else if (current[0] < covered) lost.push({ file, line, message: 'Covered on the target branch, and no longer covered.' });
      else if (current[1] < branchesCovered) {
        lost.push({ file, line, message: `${branchesCovered} branches covered on the target branch, ${current[1]} now.` });
      }
    }
  }
  return lost;
}

const listed = (entries, what) => [
  ...entries.slice(0, MAX_ANNOTATIONS).map(e => annotation(e.file, e.message, e.line)),
  ...(entries.length > MAX_ANNOTATIONS ? [`::error::${entries.length - MAX_ANNOTATIONS} more ${what} not listed.`] : []),
];

/**
 * Checks each group's patch coverage and losses. `changes` holds the PR's added lines by file and
 * the files whose patch GitHub left out, from the merge commit against its first parent; `touched`
 * is every path changed since the baseline's commit, or null when the baseline has no per-line data.
 * Returns { passed, lines }.
 */
export function compare({ current, baseline, changes, touched }) {
  const errors = [];
  const summary = [];
  const fixes = new Set();
  if (baseline?.format > FORMAT) throw new Error(`The target branch's coverage is in a newer format (${baseline.format}) than this harness reads (${FORMAT}). Move this repo's harness pins forward.`);
  const lossChecked = baseline?.format === FORMAT && touched;
  for (const group of GROUPS) {
    const now = current[group.key];
    if (!now) continue;
    const unread = [...changes.missing].filter(file => now.files[file]);
    if (unread.length > 0) throw new Error(`GitHub left out the diff for ${unread.join(', ')}, so the changed lines can't be checked.`);

    const patch = patchCoverage(now.files, changes.lines);
    summary.push(`${group.label}, this PR: ${describe(now)}. Changed lines: ${describe(patch.totals)}.`);
    const below = ['lines', 'branches'].filter(kind => rate(patch.totals[kind]) + 1e-9 < PATCH_TARGET[kind]);
    if (below.length > 0) {
      errors.push(...below.map(kind => `::error::${group.label}: ${rate(patch.totals[kind]).toFixed(2)}% of the changed ${kind} are covered, below ${PATCH_TARGET[kind]}%.`));
      errors.push(...listed(patch.short, 'changed lines short of coverage'));
      fixes.add(PATCH_FIX);
    }

    const before = baseline?.[group.key];
    if (before) summary.push(`${group.label}, target branch: ${describe(before)}.`);
    if (!lossChecked || !before) continue;
    if (!before.files) throw new Error(`The target branch's ${group.label.toLowerCase()} figure has no per-line data. Rerun the build workflow on the target branch.`);
    const lost = lostCoverage(before.files, now.files, touched);
    if (lost.length > 0) {
      errors.push(`::error::${group.label}: ${lost.length} line${lost.length === 1 ? '' : 's'} the PR didn't touch lost coverage.`, ...listed(lost, 'lines that lost coverage'));
      fixes.add(LOSS_FIX);
    }
  }
  if (!lossChecked) {
    summary.push("::warning::The target branch's coverage has no per-line data yet, so losses weren't checked. Rerun the build workflow on the target branch, with this harness version, to store it.");
  }
  if (errors.length === 0) return { passed: true, lines: [...summary, 'Coverage held.'] };
  return { passed: false, lines: [...errors, ...summary, ...fixes] };
}

/**
 * The latest successful run of this workflow on the PR's target branch, started by a push or by
 * hand in this repo, and its baseline artifact. Throws if there isn't one, since a missing
 * baseline must not pass.
 */
export async function findBaseline({ env, event, fetchImpl }) {
  const workflow = /\/\.github\/workflows\/([^@]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? '')?.[1];
  if (!workflow) throw new Error(`Can't tell the workflow file from GITHUB_WORKFLOW_REF "${env.GITHUB_WORKFLOW_REF}".`);
  const branch = event.pull_request.base.ref;
  const repo = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`;
  const get = url => getJson(url, env.GITHUB_TOKEN, fetchImpl);

  const { workflow_runs: runs } = await get(
    `${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?branch=${encodeURIComponent(branch)}&status=success&per_page=100`);
  // A fork's PR from its own branch of the same name also has this head branch, so check the event and the repo.
  const run = runs.find(r => ['push', 'workflow_dispatch'].includes(r.event) && r.head_repository?.full_name === env.GITHUB_REPOSITORY);
  if (!run) throw new Error(`No successful push run of ${workflow} on ${branch}, so there's no coverage to compare with. Run the workflow on ${branch}.`);

  const { artifacts } = await get(`${repo}/actions/runs/${run.id}/artifacts?name=${BASELINE_ARTIFACT}`);
  if (!artifacts.some(a => a.name === BASELINE_ARTIFACT && !a.expired)) {
    throw new Error(`The latest successful run on ${branch} (${run.html_url}) has no ${BASELINE_ARTIFACT} artifact, or it expired. Rerun the workflow on ${branch}.`);
  }
  return { runId: run.id, url: run.html_url };
}

const readFigure = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * The PR's added lines, from the merge commit (`head`) against its first parent, and every path
 * changed since the baseline's commit, read only when the baseline has per-line data to compare.
 */
export async function readChanges({ apiUrl, repository, token, head, baseline, fetchImpl }) {
  const api = { apiUrl, repository, token, head, fetchImpl };
  const { parents } = await getJson(`${apiUrl}/repos/${repository}/commits/${head}`, token, fetchImpl);
  if (!parents?.[0]?.sha) throw new Error(`${head} has no parent, so the PR's changed lines can't be read.`);
  const changes = changedLines(await fetchChangedFiles({ ...api, base: parents[0].sha }));
  if (baseline?.format !== FORMAT) return { changes, touched: null };
  try {
    return { changes, touched: touchedPaths(await fetchChangedFiles({ ...api, base: baseline.commit })) };
  } catch (error) {
    throw new Error(`${error.message} If the target branch built a newer commit after this run started, its baseline is ahead of ` +
      'this merge commit: start a fresh run with a push, or by removing and re-adding a label. Re-running reuses the same commit.');
  }
}

await runIfMain(import.meta.url, async env => {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'measure' && args.length === 3) {
    const { figure: result, unmeasured } = measure({ records: readRecords(args[0]), results: args[1], root: env.GITHUB_WORKSPACE ?? process.cwd() });
    const failed = unmeasuredResult(unmeasured);
    if (failed) return failed;
    fs.writeFileSync(args[2], JSON.stringify({ ...result, commit: env.GITHUB_SHA }));
    return { passed: true, lines: [`Coverage: ${describeFigure(result)}.`] };
  }
  if (mode === 'find-baseline' && args.length === 0) {
    const { runId, url } = await findBaseline({ env, event: JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) });
    fs.appendFileSync(env.GITHUB_OUTPUT, `run-id=${runId}\n`);
    return { passed: true, lines: [`Comparing with ${url}.`] };
  }
  if (mode === 'compare' && args.length === 2) {
    const allowedUserIds = parseUserIds(env.OVERRIDE_USER_IDS, 'OVERRIDE_USER_IDS');
    const { pull_request: pr } = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const api = { apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, number: pr.number, token: env.GITHUB_TOKEN };
    const baseline = readFigure(args[1]);
    const result = compare({ current: readFigure(args[0]), baseline, ...await readChanges({ ...api, head: env.GITHUB_SHA, baseline }) });
    if (result.passed) return result;
    return applyOverride(result, { label: OVERRIDE_LABEL, allowedUserIds, api, head: pr.head, authorId: pr.user?.id });
  }
  throw new Error('Usage: coverage.mjs measure <report folder> <results folder> <figure file> | find-baseline | compare <figure> <baseline>');
});
