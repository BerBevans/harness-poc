// Reads what nuget.org knows about a package, for the facts the owner decides on when an agent asks
// for a new one. Everything a package says about itself was written by a stranger, so it is only read:
// an archive is listed but never unpacked, restored or built, and nothing here holds a token.

import { RETRY_DELAYS_MS } from './pull-request.mjs';

const API = 'https://api.nuget.org/v3/';
const FILES = 'https://api.nuget.org/v3-flatcontainer/';
const TRUSTED_URL = /^https:\/\/(api|azuresearch-[a-z]+)\.nuget\.org\//;
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
export const MAX_PACKAGES = 200;

const ID = /^\w+([.-]\w+)*$/;
const VERSION = /^\d+(\.\d+){0,3}(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

/** Throws unless both are plainly a package ID and an exact version, so they are safe in a URL. */
export function checkIdentity(id, version) {
  if (!ID.test(id ?? '') || id.length > 100) throw new Error('The package ID isn\'t one nuget.org allows.');
  if (!VERSION.test(version ?? '') || version.length > 64) throw new Error('The version must be exact, such as 1.2.3 or 1.2.3-beta.1.');
}

function parseVersion(text) {
  const [, numbers, prerelease] = /^([\d.]+)(?:-([^+]*))?/.exec(text) ?? [];
  if (!numbers) throw new Error(`"${text}" isn't a version.`);
  return { numbers: [...numbers.split('.').map(Number), 0, 0, 0].slice(0, 4), labels: prerelease?.toLowerCase().split('.') ?? [] };
}

function compareLabels(a, b) {
  const [numberA, numberB] = [a, b].map(label => /^\d+$/.test(label));
  if (numberA && numberB) return Number(a) - Number(b);
  if (numberA !== numberB) return numberA ? -1 : 1;
  return a < b ? -1 : Number(a > b);
}

/** NuGet's order: four numbers, then a prerelease before its release. Build metadata doesn't count. */
export function compareVersions(a, b) {
  const [left, right] = [a, b].map(parseVersion);
  for (let i = 0; i < 4; i++) if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] - right.numbers[i];
  if (!left.labels.length || !right.labels.length) return right.labels.length - left.labels.length;
  for (let i = 0; i < Math.min(left.labels.length, right.labels.length); i++) {
    const order = compareLabels(left.labels[i], right.labels[i]);
    if (order) return order;
  }
  return left.labels.length - right.labels.length;
}

/** The version a restore picks for a dependency's range: the lowest one inside it, or undefined. */
export function lowestMatch(range, versions) {
  const [, open, low, comma, high, close] = /^([[(])?\s*([^,\s\])]*)\s*(,)?\s*([^,\s\])]*)\s*([\])])?$/.exec(range ?? '') ?? [];
  if (!low) return undefined;
  const exact = open && !comma;
  return versions.filter(version => {
    if (version.includes('-') && !low.includes('-')) return false;
    const above = compareVersions(version, low);
    if (exact) return above === 0;
    if (open === '(' ? above <= 0 : above < 0) return false;
    if (!high) return true;
    const below = compareVersions(version, high);
    return close === ']' ? below <= 0 : below < 0;
  }).sort(compareVersions)[0];
}

function closeness(framework, major) {
  if (!framework) return 1;
  const [, name, number] = /^(net|\.NETCoreApp|\.NETStandard)(\d+\.\d+)$/i.exec(framework) ?? [];
  if (!name) return 0;
  if (/standard/i.test(name)) return 10 + Number(number);
  return Number(number) >= major + 1 ? 0 : 100 + Number(number);
}

/** The dependencies a project on .NET `major` gets, or null when the package lists none it could use. */
export function dependenciesFor(entry, major) {
  const groups = entry.dependencyGroups ?? [];
  if (groups.length === 0) return [];
  const best = groups.map(group => ({ group, score: closeness(group.targetFramework, major) }))
    .filter(({ score }) => score > 0).sort((a, b) => b.score - a.score)[0];
  return best ? best.group.dependencies ?? [] : null;
}

/** The names of the files in a package, read from the zip's index without unpacking anything. */
export function listArchive(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0 || end + 22 > zip.length) throw new Error('The package isn\'t a zip file.');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const names = [];
  for (let i = 0; i < count; i++) {
    if (at + 46 > zip.length || zip.readUInt32LE(at) !== 0x02014b50) throw new Error('The package\'s zip index can\'t be read.');
    const length = zip.readUInt16LE(at + 28);
    names.push(zip.toString('utf8', at + 46, at + 46 + length));
    at += 46 + length + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return names;
}

/** The files a build runs or imports just because the package is referenced. `_._` is an empty marker. */
export const buildTimeFiles = names => names.filter(name =>
  /^(build|buildTransitive|buildMultiTargeting|analyzers)[/\\]/i.test(name) && /\.(props|targets|dll)$/i.test(name));

/** The owners nuget.org signed into a package when it was pushed, from `dotnet nuget verify`'s output. */
export function signedOwners(output) {
  const repository = output.split(/^Signature type: Repository\s*$/m)[1];
  const owners = /^Owners: (.+)$/m.exec(repository ?? '')?.[1];
  if (!owners) throw new Error('The package has no owners in a nuget.org signature.');
  return owners.split(',').map(owner => owner.trim());
}

/** Reads nuget.org. Retries a 5xx, a 429 or a network failure; a 404 is null; anything else throws. */
export function nugetClient({ fetchImpl = fetch, delays = RETRY_DELAYS_MS, sleep = ms => new Promise(done => setTimeout(done, ms)) } = {}) {
  async function get(url) {
    if (!TRUSTED_URL.test(url)) throw new Error('nuget.org pointed to another site.');
    for (let attempt = 0; ; attempt++) {
      let status = 'no answer';
      try {
        const response = await fetchImpl(url);
        if (response.ok) return response;
        if (response.status === 404) return null;
        status = response.status;
      } catch (error) {
        if (!(error instanceof TypeError)) throw error;
      }
      if (attempt >= delays.length || (status !== 'no answer' && status !== 429 && status < 500)) throw new Error(`nuget.org gave ${status} for ${url}.`);
      await sleep(delays[attempt]);
    }
  }
  const json = async url => (await get(url))?.json() ?? null;

  /** Every version of a package, lowest first, or null when nuget.org has no such package. */
  async function versions(id) {
    const index = await json(`${API}registration5-gz-semver2/${id.toLowerCase()}/index.json`);
    if (!index) return null;
    const pages = await Promise.all(index.items.map(async page => page.items ?? (await json(page['@id'])).items));
    return pages.flat().map(item => item.catalogEntry).sort((a, b) => compareVersions(a.version, b.version));
  }

  /** What the search service adds: the current owners, the downloads and whether the prefix is reserved. */
  async function search(id) {
    const { resources } = await json(`${API}index.json`);
    const service = resources.find(resource => resource['@type'].startsWith('SearchQueryService'))['@id'];
    const { data } = await json(`${service}?q=packageid:${id}&prerelease=true&semVerLevel=2.0.0`);
    return data.find(found => found.id.toLowerCase() === id.toLowerCase()) ?? null;
  }

  async function archive(id, version) {
    const [name, number] = [id, version.split('+')[0]].map(text => text.toLowerCase());
    const response = await get(`${FILES}${name}/${number}/${name}.${number}.nupkg`);
    if (!response) throw new Error('nuget.org has no file for this version.');
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_ARCHIVE_BYTES) throw new Error(`The package is over ${MAX_ARCHIVE_BYTES / 1024 / 1024} MB.`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /**
   * Everything the package brings into a project on .NET `major`, at the versions a restore would pick,
   * the higher one when two are asked for. Resolves to the packages and what couldn't be followed.
   */
  async function bringsIn(root, major) {
    const found = new Map();
    const problems = [];
    const known = new Map();
    const queue = [root];
    while (queue.length > 0) {
      const entry = queue.shift();
      const dependencies = dependenciesFor(entry, major);
      if (!dependencies) problems.push(`${entry.id} lists nothing for .NET ${major}`);
      for (const { id, range } of dependencies ?? []) {
        const key = id.toLowerCase();
        if (!known.has(key)) known.set(key, await versions(id));
        const all = known.get(key) ?? [];
        const version = lowestMatch(range, all.map(candidate => candidate.version));
        if (!version) { problems.push(`${id} ${range} has no match`); continue; }
        if (found.has(key) && compareVersions(found.get(key).version, version) >= 0) continue;
        const match = all.find(candidate => candidate.version === version);
        found.set(key, match);
        if (found.size > MAX_PACKAGES) throw new Error(`It brings in more than ${MAX_PACKAGES} packages.`);
        queue.push(match);
      }
    }
    return { packages: [...found.values()], problems };
  }

  return { versions, search, archive, bringsIn };
}
