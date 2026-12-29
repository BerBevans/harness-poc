import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTimeFiles, checkIdentity, compareVersions, dependenciesFor, listArchive, lowestMatch, MAX_ARCHIVE_BYTES, MAX_PACKAGES, nugetClient, signedOwners,
} from '../lib/nuget.mjs';

const REGISTRATION = 'https://api.nuget.org/v3/registration5-gz-semver2';
const entry = (id, version, dependencies) => ({
  id, version, ...(dependencies && { dependencyGroups: [{ targetFramework: 'net10.0', dependencies: dependencies.map(([name, range]) => ({ id: name, range })) }] }),
});

/** nuget.org, holding these answers by URL. A number is an error status; anything not listed is a 404. */
function fakeNuget(answers) {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    const answer = answers[url] ?? 404;
    if (answer instanceof Error) throw answer;
    return typeof answer === 'number' ? { ok: false, status: answer } : { ok: true, status: 200, json: async () => answer, body: answer };
  };
  return { requests, client: nugetClient({ fetchImpl, delays: [0, 0], sleep: async () => {} }) };
}

const packages = (...entries) => Object.fromEntries([...Map.groupBy(entries, e => e.id.toLowerCase())].map(([id, versions]) =>
  [`${REGISTRATION}/${id}/index.json`, { items: [{ items: versions.map(catalogEntry => ({ catalogEntry })) }] }]));

/** A zip's index, which is all that is read, for files with these names. */
function zipIndex(names) {
  const entries = names.map(name => {
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(Buffer.byteLength(name), 28);
    header.writeUInt16LE(3, 30);
    header.writeUInt16LE(2, 32);
    return Buffer.concat([header, Buffer.from(`${name}extra`)]);
  });
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(4, 16);
  return Buffer.concat([Buffer.from('data'), ...entries, end]);
}

test('only a plain package ID and an exact version are accepted', () => {
  for (const [id, version] of [['AngleSharp', '1.2.3'], ['Microsoft.Extensions.Http', '10.0.0-rc.1.25451.107'], ['a_b-c', '1.0']]) checkIdentity(id, version);
  for (const id of ['', undefined, '../x', 'a/b', 'a b', 'a?q', 'a..b', '@owner', 'a\nb', 'é', 'a'.repeat(101)]) assert.throws(() => checkIdentity(id, '1.0.0'), /package ID/, String(id));
  for (const version of ['', undefined, 'latest', '1.*', '[1.0,)', '1.0.0+x', '1.0/..', '1.0.0-', `1.0-${'a'.repeat(64)}`]) assert.throws(() => checkIdentity('A', version), /exact/, String(version));
});

test('versions are ordered as NuGet orders them', () => {
  const ordered = ['0.9', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc', '1.0', '1.0.0.1', '1.2.0', '1.10.0'];
  assert.deepEqual([...ordered].reverse().sort(compareVersions), ordered);
  for (const [a, b] of [['1.0', '1.0.0.0'], ['1.0.0-RC', '1.0.0-rc'], ['1.0.0+a', '1.0.0+b']]) assert.equal(compareVersions(a, b), 0, `${a} ${b}`);
});

test('a range gives the lowest version inside it', () => {
  const versions = ['2.0.0', '1.0.0', '1.5.0-beta', '1.5.0', '3.0.0'];
  for (const [range, expected] of [
    ['[1.0.0, )', '1.0.0'], ['1.2', '1.5.0'], ['(1.0.0, )', '1.5.0'], ['[1.5.0-alpha, )', '1.5.0-beta'], ['[2.0.0]', '2.0.0'],
    ['[1.1.0, 1.5.0)', undefined], ['[1.1.0, 1.5.0]', '1.5.0'], ['[4.0.0, )', undefined], ['(, 2.0.0]', '1.0.0'], ['(, )', '1.0.0'], [undefined, undefined],
  ]) assert.equal(lowestMatch(range, versions), expected, range);
  assert.equal(lowestMatch('[1.0.0, )', ['1.0.0+build-5']), '1.0.0+build-5', 'a hyphen in build metadata is not a prerelease');
});

test('dependencies come from the closest framework a .NET 10 project can use', () => {
  const groups = (...names) => ({ dependencyGroups: names.map(name => ({ targetFramework: name, dependencies: [{ id: name || 'any' }] })) });
  for (const [names, expected] of [
    [['.NETStandard2.0', 'net8.0', 'net10.0', 'net11.0'], 'net10.0'], [['.NETStandard2.0', '.NETCoreApp3.1', 'net8.0'], 'net8.0'],
    [['.NETFramework4.8', '.NETStandard2.0', '.NETStandard2.1'], '.NETStandard2.1'], [['', '.NETFramework4.8'], 'any'], [['net8.0-windows7.0', 'net6.0'], 'net6.0'],
    // Dapper 2.1.66 gives its .NET 8 group this name.
    [['.NETFramework4.6.1', '.NETStandard2.0', '.NETFramework8.0'], '.NETFramework8.0'], [['.NETCoreApp6.0', '.NETCoreApp3.1'], '.NETCoreApp6.0'],
    [['', 'netstandard2.0'], 'netstandard2.0'], [['net4.8', '.NETStandard2.0'], '.NETStandard2.0'], [['MonoAndroid1.0', '.NETPortable0.0-Profile259', 'net9.0'], 'net9.0'],
  ]) assert.equal(dependenciesFor(groups(...names), 10)[0].id, expected, names.join());
  assert.deepEqual(dependenciesFor({}, 10), []);
  assert.deepEqual(dependenciesFor({ dependencyGroups: [{ targetFramework: 'net10.0' }] }, 10), []);
  assert.equal(dependenciesFor(groups('.NETFramework4.8', 'net11.0'), 10), null);
  assert.equal(dependenciesFor(groups('', 'net10.0', 'somethingnew1.0'), 10), null, 'an unknown framework is never passed over');
});

const names = ({ packages: found }) => found.map(({ id, version }) => `${id} ${version}`).sort();

test('what a package brings in is followed all the way down, at the higher of two versions, whichever comes first', async () => {
  const { client } = fakeNuget(packages(
    entry('A', '1.0.0', [['C', '[1.0.0, )']]), entry('B', '1.0.0', [['c', '[2.0.0, )']]),
    entry('C', '1.0.0', [['Dropped', '[1.0.0, )'], ['Missing', '[1.0.0, )']]), entry('C', '2.0.0', [['D', '[1.0.0, )']]), entry('D', '1.0.0'), entry('Dropped', '1.0.0'),
  ));
  for (const order of [['A', 'B'], ['B', 'A']]) {
    const result = await client.bringsIn(entry('Root', '1.0.0', [...order, 'Gone'].map(id => [id, '[1.0.0, )'])), 10);
    assert.deepEqual(names(result), ['A 1.0.0', 'B 1.0.0', 'C 2.0.0', 'D 1.0.0']);
    assert.deepEqual(result.problems, ['Gone [1.0.0, ) has no match']);
  }
});

test('packages that need each other end the walk, and too many packages stop it', { timeout: 5000 }, async () => {
  const loop = fakeNuget(packages(entry('A', '1.0.0', [['B', '[1.0.0, )']]), entry('B', '1.0.0', [['A', '[1.0.0, )']])));
  assert.deepEqual(names(await loop.client.bringsIn(entry('Root', '1.0.0', [['A', '1.0.0']]), 10)), ['A 1.0.0', 'B 1.0.0']);
  const many = count => entry('Root', '1.0.0', Array.from({ length: count }, (_, i) => [`Missing${i}`, '1.0.0']));
  assert.equal((await fakeNuget({}).client.bringsIn(many(MAX_PACKAGES), 10)).problems.length, MAX_PACKAGES);
  await assert.rejects(fakeNuget({}).client.bringsIn(many(MAX_PACKAGES + 1), 10), /more than 200/);
});

test('a hostile ID never reaches an address, wherever it comes from', async () => {
  const { client, requests } = fakeNuget({});
  const { problems } = await client.bringsIn(entry('Root', '1.0.0', [['../../evil', '1.0.0']]), 10);
  assert.deepEqual(problems, ['../../evil 1.0.0 has no match']);
  for (const call of [client.versions('../x'), client.search('a&q=b'), client.archive('a/b', '1.0.0'), client.archive('A', '1/../2')]) await assert.rejects(call, /package ID|exact/);
  assert.equal(requests.length, 0);
});

test('a package with nothing for the project\'s framework is reported, not taken to bring in nothing', async () => {
  const root = { id: 'Old', version: '1.0.0', dependencyGroups: [{ targetFramework: '.NETFramework4.8' }] };
  assert.deepEqual(await fakeNuget({}).client.bringsIn(root, 10), { packages: [], problems: ['what Old 1.0.0 needs on .NET 10 isn\'t clear'] });
});

test('versions come back in order from every page, and an unknown package is null', async () => {
  const page = `${REGISTRATION}/a/page/2.json`;
  const { client, requests } = fakeNuget({
    [`${REGISTRATION}/a/index.json`]: { items: [{ '@id': page }, { items: [{ catalogEntry: entry('A', '1.0.0') }] }] },
    [page]: { items: [{ catalogEntry: entry('A', '10.0.0') }, { catalogEntry: entry('A', '2.0.0') }] },
  });
  assert.deepEqual((await client.versions('A')).map(({ version }) => version), ['1.0.0', '2.0.0', '10.0.0']);
  assert.equal(await client.versions('Missing'), null);
  for (const { options } of requests) {
    assert.deepEqual(Object.keys(options).sort(), ['redirect', 'signal'], 'no token or other header is sent');
    assert.equal(options.redirect, 'error');
  }
});

test('a passing failure is retried, a lasting one throws, and another site is never read', async () => {
  const url = `${REGISTRATION}/a/index.json`;
  let calls = 0;
  const flaky = nugetClient({ delays: [0], sleep: async () => {}, fetchImpl: async () => (calls++ ? { ok: true, json: async () => ({ items: [] }) } : { ok: false, status: 503 }) });
  assert.deepEqual(await flaky.versions('A'), []);
  for (const [answer, tries] of [[503, 3], [new TypeError('fetch failed'), 3], [403, 1]]) {
    const { client, requests } = fakeNuget({ [url]: answer });
    await assert.rejects(client.versions('A'), /nuget\.org gave/);
    assert.equal(requests.length, tries);
  }
  const { client, requests } = fakeNuget({ [url]: { items: [{ '@id': 'https://api.nuget.org.evil.example/page' }] } });
  await assert.rejects(client.versions('A'), /another site/);
  assert.equal(requests.length, 1);
});

test('the search result is the package asked for, not the first one returned', async () => {
  const service = 'https://azuresearch-usnc.nuget.org/query';
  const { client } = fakeNuget({
    'https://api.nuget.org/v3/index.json': { resources: [{ '@type': 'SearchQueryService', '@id': service }] },
    [`${service}?q=packageid:A&prerelease=true&semVerLevel=2.0.0`]: { data: [{ id: 'AB' }, { id: 'a', verified: true }] },
    [`${service}?q=packageid:B&prerelease=true&semVerLevel=2.0.0`]: { data: [] },
  });
  assert.equal((await client.search('A')).verified, true);
  assert.equal(await client.search('B'), null);
});

test('a package is downloaded from its lower-case address, and refused once it is too big', async () => {
  const url = 'https://api.nuget.org/v3-flatcontainer/a.b/1.0.0-rc/a.b.1.0.0-rc.nupkg';
  assert.equal(String(await fakeNuget({ [url]: [Buffer.from('zi'), Buffer.from('p')] }).client.archive('A.B', '1.0.0-RC+build')), 'zip');
  const huge = { length: MAX_ARCHIVE_BYTES + 1 };
  await assert.rejects(fakeNuget({ [url]: [huge] }).client.archive('A.B', '1.0.0-rc'), /over 100 MB/);
  await assert.rejects(fakeNuget({}).client.archive('A.B', '1.0.0-rc'), /no file/);
});

test('a package\'s files are listed from its index, and a damaged one is refused', () => {
  const names = ['A.nuspec', 'lib/net10.0/A.dll', 'build/A.targets'];
  assert.deepEqual(listArchive(zipIndex(names)), names);
  assert.throws(() => listArchive(Buffer.from('not a zip')), /isn't a zip/);
  for (const count of [2, 9]) {
    const damaged = zipIndex(names);
    damaged.writeUInt16LE(count, damaged.length - 12);
    assert.throws(() => listArchive(damaged), /can't be read/, `says it holds ${count} files`);
  }
});

test('only files a build picks up by itself count as running at build time', () => {
  const running = ['build/A.props', 'buildTransitive/net10.0/A.targets', 'buildMultiTargeting/A.targets', 'analyzers/dotnet/cs/A.dll'];
  assert.deepEqual(buildTimeFiles([...running, 'build/_._', 'build/readme.txt', 'tools/A.dll', 'lib/net10.0/A.dll', 'content/build/A.props']), running);
  for (const hidden of ['b%75ild/A.targets', './build/A.targets', '/build/A.targets', 'lib/../build/A.targets', 'build\\A.targets', 'BUILD/A.TARGETS', 'buildCrossTargeting/A.targets']) {
    assert.equal(buildTimeFiles([hidden]).length, 1, hidden);
  }
});

test('owners are read from nuget.org\'s signature, never from the author\'s', () => {
  // From `dotnet nuget verify` on Humanizer.Core 3.0.10, with the certificate details cut.
  const author = 'Signature type: Author\nVerifying the author primary signature with certificate: \n  Subject Name: CN=Humanizer (.NET Foundation)\nTimestamp: 03/07/2026 05:19:17\n';
  const repository = 'Signature type: Repository\nService index: https://api.nuget.org/v3/index.json\nOwners: dotnetfoundation, Humanizer\nVerifying the repository countersignature with certificate: \n';
  assert.deepEqual(signedOwners(`${author}\n${repository}`), ['dotnetfoundation', 'Humanizer']);
  for (const output of ['', author, `Owners: Forged\n${author}`, repository.replace(/^Owners.*\n/m, '')]) assert.throws(() => signedOwners(output), /no owners/);
});
