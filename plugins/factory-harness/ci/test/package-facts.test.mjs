import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isTrusted } from '../factory-trigger.mjs';
import { code, gather, hardStops, NEW_PACKAGE_DAYS, NEW_VERSION_DAYS, post, report, verifiedOwners } from '../package-facts.mjs';
import { listArchive } from '../lib/nuget.mjs';
import { zipIndex } from './helpers.mjs';
import { env as stepEnv, readWorkflow } from './workflow-jobs.mjs';

const NOW = new Date('2026-12-29T12:00:00Z');
const daysAgo = days => new Date(NOW - days * 24 * 60 * 60 * 1000).toISOString();
const entry = (version, days, more = {}) => ({ id: 'Sound', version, published: daysAgo(days), listed: true, licenseExpression: 'MIT', ...more });
const flaw = { severity: '2', advisoryUrl: 'https://github.com/advisories/GHSA-1' };

/** The facts about version 2.0.0 of a sound package, with parts of nuget.org's answers replaced. */
const factsOf = ({ asked = {}, versions, client = {}, ...more } = {}) => gather({
  id: 'sound', version: '2.0', now: NOW, owners: archive => [`owner of ${listArchive(archive)[0]}`],
  client: {
    versions: async () => versions ?? [entry('1.0.0', 900), entry('1.5.0', 400), { ...entry('2.0.0', 200), ...asked }],
    search: async () => ({ owners: ['someone'], totalDownloads: 5, verified: true }),
    archive: async (id, version) => zipIndex([`build/${version}.props`]),
    bringsIn: async () => ({ packages: [{ id: 'Dep', version: '1.0.0', published: daysAgo(100) }], problems: [] }),
    ...client,
  },
  ...more,
});
const failing = async () => { throw new Error('nuget.org gave 503'); };

test('a sound package has no hard stop, and shows its owners when this version, the one before and the oldest were signed', async () => {
  const facts = await factsOf();
  assert.deepEqual(hardStops(facts), { stops: [], unchecked: [] });
  assert.deepEqual([facts.id, facts.version, facts.versionDays, facts.packageDays], ['Sound', '2.0.0', 200, 900]);
  const text = report(facts);
  assert.match(text, /^No hard stop\.$/m);
  assert.match(text, /`2\.0\.0`: `owner of build\/2\.0\.0\.props`<br>`1\.5\.0`: `owner of build\/1\.5\.0\.props`<br>`1\.0\.0`: `owner of build\/1\.0\.0\.props`/);
  assert.match(text, /\| Runs or is imported during a build \| `Sound 2\.0\.0`: `build: 2\.0\.0\.props`<br>`Dep 1\.0\.0`: `build: 1\.0\.0\.props` \|/);
  assert.match(text, /\| `Dep 1\.0\.0` \|/);
  assert.doesNotMatch(text, /under \d+|couldn't check/i);
});

test('only a known vulnerability, an unlisted version or a critical bug is a hard stop', async () => {
  const flawedDependency = async () => ({ packages: [{ id: 'Dep', version: '1.0.0', vulnerabilities: [flaw] }], problems: [] });
  for (const [change, stop] of [
    [{ asked: { vulnerabilities: [flaw] } }, /`Sound 2\.0\.0` has a known vulnerability \(`high`\)/],
    [{ client: { bringsIn: flawedDependency } }, /`Dep 1\.0\.0` has a known vulnerability/],
    [{ asked: { listed: false, published: '1900-01-01T00:00:00Z' } }, /unlisted/],
    [{ asked: { deprecation: { reasons: ['Other', 'CriticalBugs'] } } }, /critical bugs/],
  ]) {
    const facts = await factsOf(change);
    assert.equal(hardStops(facts).stops.length, 1, String(stop));
    assert.match(hardStops(facts).stops[0], stop);
    assert.match(report(facts), /^\*\*Hard stop:\*\*$/m);
  }
  const shown = report(await factsOf({ asked: { licenseExpression: '', deprecation: { reasons: ['Legacy'], alternatePackage: { id: 'Newer' } } } }));
  assert.match(shown, /^No hard stop\.$/m);
  assert.match(shown, /\*\*yes:\*\* `Legacy`, replaced by `Newer`/);
  assert.match(shown, /\*\*none listed\*\*/);
});

test('what a dependency runs during a build is shown, and a new or unlisted one is flagged ahead of the rest', async () => {
  const archive = async id => zipIndex(id === 'Dep' ? ['analyzers/cs/Dep.dll', 'analyzers/vb/Dep.dll', 'analyzers/cs/Other.dll', 'build/net8.0/Dep.targets', 'build/net10.0/Dep.targets'] : ['lib/Sound.dll']);
  const old = Array.from({ length: 40 }, (_, i) => ({ id: `Old${i}`, version: '3.0.0', published: daysAgo(NEW_VERSION_DAYS) }));
  const packages = [...old, { id: 'Dep', version: '1.0.0', published: daysAgo(NEW_VERSION_DAYS - 1) }, { id: 'Gone', version: '1.0.0', listed: false, published: '1900-01-01T00:00:00Z' }];
  const text = report(await factsOf({ client: { archive, bringsIn: async () => ({ packages, problems: [] }) }, owners: () => ['someone'] }));
  assert.match(text, /during a build \| `Dep 1\.0\.0`: `build: Dep\.targets`, `analyzers: Dep\.dll`, `analyzers: Other\.dll` \|/);
  assert.match(text, /\| `Dep 1\.0\.0` \(\*\*under 14 days old\*\*\), `Gone 1\.0\.0` \(\*\*unlisted, age unknown\*\*\), `Old0 3\.0\.0`, .*, `Old37 3\.0\.0`, and 2 more \|/);
});

test('owners from before are shown even when those versions are unlisted or a new one has a lower number', async () => {
  const unlisted = version => entry(version, 0, { listed: false, published: '1900-01-01T00:00:00Z' });
  const text = report(await factsOf({ versions: [unlisted('0.9.0'), unlisted('1.0.0'), entry('2.0.0', 100)] }));
  assert.match(text, /`1\.0\.0`: `owner of build\/1\.0\.0\.props`<br>`0\.9\.0`:/);
  assert.match(text, /`100` days, `3` versions, `2` of them unlisted/);
  const lowNumber = report(await factsOf({ versions: [entry('0.0.1', 5), entry('1.0.0', 900), entry('1.9.0', 4), entry('2.0.0', 3)] }));
  assert.match(lowNumber, /`1\.9\.0`: .*`1\.0\.0`: `owner of build\/1\.0\.0\.props`<br>`0\.0\.1`:/);
});

test('a package or version nuget.org does not have is a hard stop', async () => {
  assert.match(report(await factsOf({ client: { versions: async () => null } })), /no such package/);
  assert.match(report(await factsOf({ versions: [entry('1.0.0', 900)] })), /no such version/);
});

test('a new version and a new package are flagged up to the limit, and not from it on', async () => {
  const flags = async (version, first) => [...report(await factsOf({ versions: [entry('1.0.0', first), entry('2.0.0', version)] })).matchAll(/\*\*under (\d+)\*\*/g)].map(match => Number(match[1]));
  assert.deepEqual(await flags(NEW_VERSION_DAYS - 1, NEW_PACKAGE_DAYS - 1), [NEW_VERSION_DAYS, NEW_PACKAGE_DAYS]);
  assert.deepEqual(await flags(NEW_VERSION_DAYS, NEW_PACKAGE_DAYS), []);
});

test('a fact that could not be had says so, and never clears the package', async () => {
  for (const bringsIn of [failing, async () => ({ packages: [], problems: ['Gone 1.0.0 has no match', 'Gone 1.0.0 has no match'] })]) {
    const facts = await factsOf({ client: { bringsIn } });
    assert.equal(hardStops(facts).unchecked.length, 1);
    assert.match(report(facts), /^\*\*Not cleared\.\*\*$/m);
  }
  for (const [client, count, names] of [
    [{ search: async () => null }, 1, ['Downloads', 'Owners now']],
    [{ archive: failing }, 3, ['Owners when signed', 'Runs or is imported during a build']],
  ]) {
    const facts = await factsOf({ client });
    assert.equal(hardStops(facts).unchecked.length, count);
    assert.match(report(facts), /^\*\*Not cleared\.\*\*$/m);
    for (const name of names) assert.match(report(facts), new RegExp(`\\| ${name} \\| [^|]*\\*\\*couldn't check`), name);
  }
  await assert.rejects(factsOf({ client: { versions: failing } }), /503/);
});

test('owners count only when the signature verifies, and a dotnet that did not run is not blamed on the package', () => {
  const ran = result => (command, args, { cwd }) => {
    assert.equal(fs.readFileSync(path.join(cwd, args[2]), 'utf8'), 'zip');
    return { stdout: 'Signature type: Repository\nOwners: someone\n', ...result };
  };
  const check = result => verifiedOwners(Buffer.from('zip'), ran(result));
  assert.deepEqual(check({ status: 0 }), ['someone']);
  assert.throws(() => check({ status: 1 }), /doesn't verify/);
  for (const result of [{ status: null, error: new Error('ENOENT') }, { status: null }]) assert.throws(() => check(result), /couldn't be run/);
});

test('a stranger\'s text is only ever code', async () => {
  for (const [text, expected] of [['a`@owner`b', '`a @owner b`'], ['x|y\n\n# z', '`x y  # z`'], ['`', '` `'], ['', '` `'], ['a'.repeat(300), `\`${'a'.repeat(200)}\``]]) assert.equal(code(text), expected);
  const hostile = 'x` @owner [l](https://evil.example) <img src=x> |\n# h';
  const text = report(await factsOf({
    asked: { licenseExpression: hostile, projectUrl: hostile, vulnerabilities: [{ severity: '9', advisoryUrl: hostile }], deprecation: { reasons: [hostile], alternatePackage: { id: hostile } } },
    owners: () => [hostile], client: { search: async () => ({ owners: hostile, totalDownloads: hostile }), archive: async () => zipIndex([`build/${hostile}.props`]),
      bringsIn: async () => ({ packages: [{ id: hostile, version: hostile, published: daysAgo(1) }], problems: [hostile] }) },
  }));
  assert.ok(text.includes('evil.example'));
  assert.doesNotMatch(text.replace(/`[^`\n]*`/g, ''), /owner \[|@owner|evil|<img|# h/);
});

test('the report goes to the run\'s page, and to the issue only when one is named', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => { requests.push({ url, body: JSON.parse(options.body).body }); return { ok: true, status: 201, json: async () => ({}) }; };
  const facts = await factsOf();
  const env = { GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'acme/product', GITHUB_TOKEN: 't' };
  const page = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'facts-')), 'summary.md');
  await post({ facts, env: { ...env, GITHUB_STEP_SUMMARY: page }, fetchImpl });
  assert.equal(fs.readFileSync(page, 'utf8'), `${report(facts)}\n`);
  await assert.rejects(post({ facts, env: { ...env, ISSUE_NUMBER: '4/x' }, fetchImpl }), /ISSUE_NUMBER/);
  assert.equal(requests.length, 0);
  await post({ facts, env: { ...env, ISSUE_NUMBER: '4' }, fetchImpl });
  assert.deepEqual(requests, [{ url: 'https://api.example/repos/acme/product/issues/4/comments', body: report(facts) }]);
});

test('the job that reads the package can do nothing, and the report\'s author is not one the agents trust', () => {
  const { code: workflow, step, keys, granted } = readWorkflow('package-facts.yml');
  assert.deepEqual(keys(), { facts: [], post: [] });
  assert.deepEqual(granted(), { facts: [], post: ['issues: write'] });
  assert.doesNotMatch(workflow, /secrets\./);
  assert.doesNotMatch(workflow.replace(/^run-name:.*$/m, ''), /^ *(- )?run:.*\$\{\{/m);
  assert.equal(stepEnv(step('post', 'Report the facts'), 'GITHUB_TOKEN'), '${{ github.token }}');
  const comment = { user: { id: 41898282, type: 'Bot', login: 'github-actions[bot]' } };
  assert.equal(isTrusted(comment, { ownerUserIds: [1], appSlugs: ['acme-factory-spec', 'acme-factory-implementer'] }), false);
});
