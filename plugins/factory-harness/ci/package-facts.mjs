// Gathers the facts the owner decides on when an agent asks for a new package, and reports them.
//
// Usage: node package-facts.mjs gather <facts file>   (no token: it reads strangers' files)
//        node package-facts.mjs post <facts file>     (issues write, when there is an issue)
// Environment for gather: PACKAGE_ID, PACKAGE_VERSION.
// Environment for post: ISSUE_NUMBER (empty for none), GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN,
// GITHUB_STEP_SUMMARY.
//
// Post writes everything from the facts file as code, so a package can't put a link, a mention or
// formatting into the comment. The comment must not come from an App in FACTORY_APP_SLUGS, or the
// agents would read strangers' words as trusted: post uses the workflow's own token, which isn't one.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { githubClient } from './implement-post.mjs';
import { buildTimeFiles, checkIdentity, compareVersions, listArchive, nugetClient, signedOwners } from './lib/nuget.mjs';
import { runIfMain } from './lib/pull-request.mjs';

export const DOTNET_MAJOR = 10;
export const NEW_VERSION_DAYS = 14;
export const NEW_PACKAGE_DAYS = 90;
const MAX_LISTED = 40;
const SEVERITIES = ['low', 'moderate', 'high', 'critical'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** The owners nuget.org signed into a downloaded package. Throws unless its signature verifies. */
export function verifiedOwners(archive, run = spawnSync) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'package-'));
  try {
    fs.writeFileSync(path.join(folder, 'package.nupkg'), archive);
    const { status, stdout, error } = run('dotnet', ['nuget', 'verify', 'package.nupkg', '-v', 'normal'], { cwd: folder, encoding: 'utf8', timeout: 120_000 });
    if (error || status === null) throw new Error('dotnet couldn\'t be run, so the signature wasn\'t checked.');
    if (status !== 0) throw new Error('The package\'s signature doesn\'t verify.');
    return signedOwners(stdout);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** A fact, or why it couldn't be had. A fact that is missing must never look like a good one. */
async function attempt(read) {
  try {
    return { value: await read() };
  } catch (error) {
    return { problem: error.message };
  }
}

const vulnerabilities = entry => (entry.vulnerabilities ?? []).map(({ severity, advisoryUrl }) =>
  ({ id: entry.id, version: entry.version, severity: SEVERITIES[severity] ?? 'unknown', advisoryUrl }));

/** Resolves to the facts about one version, or to { missing } when nuget.org doesn't have it. */
export async function gather({ id, version, client = nugetClient(), owners = verifiedOwners, now = new Date() }) {
  checkIdentity(id, version);
  const all = await client.versions(id);
  if (!all) return { id, version, missing: 'package' };
  const entry = all.find(candidate => compareVersions(candidate.version, version) === 0);
  if (!entry) return { id, version, missing: 'version' };

  // An unlisted version's date is 1900, so it says nothing about age. It still counts for the owners, or
  // someone who took a package over could hide that by unlisting the versions from before. The oldest by
  // date counts as well as the lowest, or they could hide it by publishing a low version number.
  const dated = all.filter(candidate => new Date(candidate.published).getFullYear() > 1900);
  const first = dated.toSorted((a, b) => new Date(a.published) - new Date(b.published))[0];
  const signed = async candidate => ({ version: candidate.version, owners: owners(await client.archive(candidate.id, candidate.version)) });
  const others = [...new Set([all[all.indexOf(entry) - 1], first, all[0]])].filter(candidate => candidate && candidate !== entry);
  const filesIn = async found => ({
    of: `${found.id} ${found.version}`,
    ...await attempt(async () => buildTimeFiles(listArchive(await client.archive(found.id, found.version)))),
  });
  const ageOf = candidate => Math.floor((now - new Date(candidate.published)) / DAY_MS);
  const age = candidate => dated.includes(candidate) ? ageOf(candidate) : undefined;
  return {
    id: entry.id, version: entry.version, listed: entry.listed !== false,
    deprecated: entry.deprecation && { reasons: entry.deprecation.reasons ?? [], instead: entry.deprecation.alternatePackage?.id },
    versionDays: age(entry), packageDays: age(first), versions: all.length, unlisted: all.filter(({ listed }) => listed === false).length,
    licence: entry.licenseExpression || entry.licenseUrl, project: entry.projectUrl,
    vulnerabilities: vulnerabilities(entry),
    search: await attempt(async () => {
      const found = await client.search(id);
      if (!found) throw new Error('It isn\'t in nuget.org\'s search.');
      return { owners: [found.owners].flat(), downloads: found.totalDownloads, verified: found.verified === true };
    }),
    signedOwners: await Promise.all([entry, ...others].map(candidate => attempt(() => signed(candidate)))),
    buildFiles: await filesIn(entry),
    bringsIn: await attempt(async () => {
      const brought = await client.bringsIn(entry, DOTNET_MAJOR);
      const flags = found => ({ unlisted: found.listed === false, isNew: found.listed !== false && ageOf(found) < NEW_VERSION_DAYS });
      // The flagged ones first, so the report's limit on a list can't leave them out.
      const isFlagged = found => Number(Object.values(flags(found)).includes(true));
      const packages = brought.packages.toSorted((a, b) => isFlagged(b) - isFlagged(a));
      // One at a time, keeping only the names, since there can be many and each can be large.
      const buildFiles = [];
      for (const found of packages) buildFiles.push(await filesIn(found));
      return {
        packages: packages.map(found => ({ name: `${found.id} ${found.version}`, ...flags(found) })),
        problems: [...new Set(brought.problems)], vulnerabilities: packages.flatMap(vulnerabilities), buildFiles,
      };
    }),
  };
}

/** Text from the facts file as inline code, which GitHub never turns into a link, a mention or markup. */
export const code = text => `\`${String(text).replace(/[`|\p{C}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 200) || ' '}\``;
const shown = (items, separator, show) => items.slice(0, MAX_LISTED).map(show).join(separator) +
  (items.length > MAX_LISTED ? `${separator}and ${items.length - MAX_LISTED} more` : '');
const list = items => items.length === 0 ? 'none' : shown(items, ', ', code);
const bullets = items => shown(items, '\n', item => `- ${item}`);
const or = ({ value, problem }, show) => value === undefined ? `**couldn't check:** ${code(problem)}` : show(value);

const buildFacts = ({ buildFiles, bringsIn }) => [buildFiles, ...bringsIn.value?.buildFiles ?? []];

/** What rules the package out, and what would have to be checked by hand before it is ruled in. */
export function hardStops(facts) {
  if (facts.missing) return { stops: [`nuget.org has no such ${facts.missing === 'package' ? 'package' : 'version'}`], unchecked: [] };
  const vulnerable = [...facts.vulnerabilities, ...facts.bringsIn.value?.vulnerabilities ?? []];
  return {
    stops: [
      ...vulnerable.map(found => `${code(`${found.id} ${found.version}`)} has a known vulnerability (${code(found.severity)}): ${code(found.advisoryUrl)}`),
      ...(facts.listed ? [] : ['this version is unlisted']),
      ...(facts.deprecated?.reasons.includes('CriticalBugs') ? ['it is deprecated for critical bugs'] : []),
    ],
    unchecked: [
      ...(facts.search.problem ? ['its downloads and its owners now'] : []),
      ...(facts.signedOwners.some(({ problem }) => problem) ? ['its owners when signed'] : []),
      ...(facts.bringsIn.problem ? ['what it brings in'] : facts.bringsIn.value.problems.map(code)),
      ...buildFacts(facts).filter(({ problem }) => problem).map(({ of }) => `what ${code(of)} runs during a build`),
    ],
  };
}

/**
 * The files a build picks up, by package, props and targets first. A package often has the same file for
 * each framework and language, so each name is shown once.
 */
function buildRow(facts) {
  const isDll = name => Number(/\.dll$/i.test(name));
  const distinct = names => [...new Set(names.map(name => `${name.split('/')[0]}: ${path.posix.basename(name)}`))].toSorted((a, b) => isDll(a) - isDll(b));
  const found = buildFacts(facts).filter(({ value, problem }) => problem || value.length > 0)
    .map(fact => `${code(fact.of)}: ${or(fact, names => list(distinct(names)))}`);
  return found.length > 0 ? shown(found, '<br>', text => text) : 'none';
}

function rows(facts) {
  const young = (days, limit) => days === undefined ? 'unknown' : `${code(days)} days${days < limit ? ` - **under ${limit}**` : ''}`;
  const { deprecated } = facts;
  return [
    ['This version published', young(facts.versionDays, NEW_VERSION_DAYS)],
    ['Package first published', `${young(facts.packageDays, NEW_PACKAGE_DAYS)}, ${code(facts.versions)} versions${facts.unlisted ? `, ${code(facts.unlisted)} of them unlisted` : ''}`],
    ['Deprecated', deprecated ? `**yes:** ${list(deprecated.reasons)}${deprecated.instead ? `, replaced by ${code(deprecated.instead)}` : ''}` : 'no'],
    ['Licence', facts.licence ? code(facts.licence) : '**none listed**, check by hand'],
    ['Downloads', or(facts.search, ({ downloads }) => code(downloads))],
    ['Owners now', or(facts.search, ({ owners, verified }) => `${list(owners)}, ${verified ? 'with' : 'without'} a reserved prefix`)],
    ['Owners when signed', facts.signedOwners.map(signed => or(signed, ({ version, owners }) => `${code(version)}: ${list(owners)}`)).join('<br>')],
    ['Runs or is imported during a build', buildRow(facts)],
    [`Brings in, on .NET ${DOTNET_MAJOR}`, or(facts.bringsIn, ({ packages }) => packages.length === 0 ? 'none' :
      shown(packages, ', ', ({ name, unlisted, isNew }) =>
        code(name) + (unlisted ? ' (**unlisted, age unknown**)' : isNew ? ` (**under ${NEW_VERSION_DAYS} days old**)` : '')))],
    ['Project page', facts.project ? code(facts.project) : 'none'],
  ];
}

export function report(facts) {
  const { stops, unchecked } = hardStops(facts);
  const verdict = stops.length > 0 ? ['**Hard stop:**', '', bullets(stops)] : [unchecked.length > 0 ? '**Not cleared.**' : 'No hard stop.'];
  return [
    `### Package facts: ${code(facts.id)} ${code(facts.version)}`, '',
    ...verdict, '',
    ...(unchecked.length > 0 ? ['**Couldn\'t check, so look by hand:**', '', bullets(unchecked), ''] : []),
    ...(facts.missing ? [] : ['| Fact | Found |', '|---|---|', ...rows(facts).map(([name, found]) => `| ${name} | ${found} |`), '']),
    'A script read these from nuget.org. To decide: can the framework or a listed package do it instead, are the owners who you\'d expect, ' +
      'and is what it brings in and runs during a build worth it?',
  ].join('\n');
}

export async function post({ facts, env, fetchImpl = fetch }) {
  const issue = env.ISSUE_NUMBER ?? '';
  if (!/^(\d{1,9})?$/.test(issue)) throw new Error('ISSUE_NUMBER must be an issue number, or empty for none.');
  const body = report(facts);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${body}\n`);
  if (issue === '') return { passed: true, lines: ['No issue was named, so the facts are only on this run\'s page.'] };
  const client = githubClient({ apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl });
  await client.comment(Number(issue), body);
  return { passed: true, lines: [`Posted the facts on #${issue}.`] };
}

await runIfMain(import.meta.url, async env => {
  const [mode, file] = process.argv.slice(2);
  if (!['gather', 'post'].includes(mode) || !file) throw new Error('Usage: package-facts.mjs gather|post <facts file>');
  if (mode === 'post') return post({ facts: JSON.parse(fs.readFileSync(file, 'utf8')), env });
  const facts = await gather({ id: env.PACKAGE_ID, version: env.PACKAGE_VERSION });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(facts));
  return { passed: true, lines: ['Gathered the facts.'] };
});
