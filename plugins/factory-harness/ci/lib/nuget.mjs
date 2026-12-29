// Reads what nuget.org knows about a package, for the facts the owner decides on when an agent asks
// for a new one. Everything a package says about itself was written by a stranger, so it is only read:
// an archive is listed but never unpacked, restored or built, and nothing here holds a token.

import path from 'node:path';
import { RETRY_DELAYS_MS } from './pull-request.mjs';

const API = 'https://api.nuget.org/v3/';
const FILES = 'https://api.nuget.org/v3-flatcontainer/';
const TRUSTED_URL = /^https:\/\/(api|azuresearch-[a-z]+)\.nuget\.org\//;
export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
export const MAX_PACKAGES = 200;
const TIMEOUT_MS = 60_000;

const ID = /^\w+([.-]\w+)*$/;
const VERSION = /^\d+(\.\d+){0,3}(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

const isId = id => ID.test(id ?? '') && id.length <= 100;

/** Throws unless both are plainly a package ID and an exact version, so they are safe in an address. */
export function checkIdentity(id, version) {
  if (!isId(id)) throw new Error('The package ID isn\'t one nuget.org allows.');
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

/**
 * The version a restore picks for a dependency's range: the lowest one inside it, or undefined. It skips
 * a prerelease unless the range starts at one (tried on 2026-12-29 with SDK 10.0).
 */
export function lowestMatch(range, versions) {
  const [, open, low, comma, high, close] = /^([[(])?\s*([^,\s\])]*)\s*(,)?\s*([^,\s\])]*)\s*([\])])?$/.exec(range ?? '') ?? [];
  if (!low && !comma) return undefined;
  const exact = open && !comma;
  const allowsPrerelease = low && parseVersion(low).labels.length > 0;
  return versions.filter(version => {
    if (!allowsPrerelease && parseVersion(version).labels.length > 0) return false;
    const above = low ? compareVersions(version, low) : 1;
    if (exact) return above === 0;
    if (open === '(' ? above <= 0 : above < 0) return false;
    if (!high) return true;
    const below = compareVersions(version, high);
    return close === ']' ? below <= 0 : below < 0;
  }).sort(compareVersions)[0];
}

const OTHER_PLATFORMS = /^(\.NETFramework[1-4]\.|\.NETPortable|\.NETCore\d|\.NETPlatform|ASP\.Net|DNX|Mono|Silverlight|UAP|Windows|Xamarin|Tizen|native)|^net\d+\.\d+-/i;

/** How close a framework is to .NET `major`: 0 is unusable, and undefined is a name this doesn't know. */
function closeness(framework, major) {
  if (!framework) return 1;
  if (OTHER_PLATFORMS.test(framework)) return 0;
  const standard = /^\.?NETStandard(\d+(\.\d+)?)$/i.exec(framework);
  if (standard) return 10 + Number(standard[1]);
  // nuget.org gives some packages' .NET 5 and later as .NETFramework8.0 or .NETCoreApp6.0.
  const [, name, number] = /^(net|\.?NETCoreApp|\.NETFramework)(\d+(?:\.\d+)?)$/i.exec(framework) ?? [];
  if (!name) return undefined;
  const usable = Number(number) < major + 1 && (Number(number) >= 5 || /app$/i.test(name));
  return usable ? 100 + Number(number) : 0;
}

/**
 * The dependencies a project on .NET `major` gets, or null when that isn't certain: the package lists
 * none for a framework it could use, or names a framework this doesn't know.
 */
export function dependenciesFor(entry, major) {
  const groups = (entry.dependencyGroups ?? []).map(group => ({ ...group, score: closeness(group.targetFramework, major) }));
  if (groups.length === 0) return [];
  const best = groups.toSorted((a, b) => b.score - a.score)[0];
  return groups.some(({ score }) => score === undefined) || best.score === 0 ? null : best.dependencies ?? [];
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
  if (at !== end) throw new Error('The package\'s zip index can\'t be read.');
  return names;
}

// A restore decodes %62uild/A.targets and tidies ./build/A.targets, and the build then runs both
// (tried on 2026-12-29 with SDK 10.0).
const restoredName = name => path.posix.normalize(`/${name
  .replace(/%([0-9a-f]{2})/gi, (_, code) => String.fromCharCode(parseInt(code, 16))).replaceAll('\\', '/')}`).slice(1);

/** The files a build runs or imports just because the package is referenced. */
export const buildTimeFiles = names => names.map(restoredName).filter(name =>
  /^(build|buildTransitive|buildMultiTargeting|buildCrossTargeting|analyzers)\//i.test(name) && /\.(props|targets|dll)$/i.test(name));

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
        const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (response.ok) return response;
        if (response.status === 404) return null;
        status = response.status;
      } catch (error) {
        if (!(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
      }
      if (attempt >= delays.length || (status !== 'no answer' && status !== 429 && status < 500)) throw new Error(`nuget.org gave ${status} for ${url}.`);
      await sleep(delays[attempt]);
    }
  }
  const json = async url => (await get(url))?.json() ?? null;
  async function required(url) {
    const answer = await json(url);
    if (!answer) throw new Error(`nuget.org gave 404 for ${url}.`);
    return answer;
  }

  /** Every version of a package, lowest first, or null when nuget.org has no such package. */
  async function versions(id) {
    checkIdentity(id, '1.0.0');
    const index = await json(`${API}registration5-gz-semver2/${id.toLowerCase()}/index.json`);
    if (!index) return null;
    const pages = await Promise.all(index.items.map(async page => page.items ?? (await required(page['@id'])).items));
    return pages.flat().map(item => item.catalogEntry).sort((a, b) => compareVersions(a.version, b.version));
  }

  /** What the search service adds: the current owners, the downloads and whether the prefix is reserved. */
  async function search(id) {
    checkIdentity(id, '1.0.0');
    const { resources } = await required(`${API}index.json`);
    const service = resources.find(resource => resource['@type'].startsWith('SearchQueryService'))['@id'];
    const { data } = await required(`${service}?q=packageid:${id}&prerelease=true&semVerLevel=2.0.0`);
    return data.find(found => found.id.toLowerCase() === id.toLowerCase()) ?? null;
  }

  async function archive(id, version) {
    const [name, number] = [id, version.split('+')[0]].map(text => text.toLowerCase());
    checkIdentity(name, number);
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
   * Everything the package brings into a project on .NET `major`, and what couldn't be followed. Where
   * two versions are asked for, the higher one counts, even if what asked for it was itself replaced.
   */
  async function bringsIn(root, major) {
    const known = new Map();
    const found = new Map();
    const resolve = async ({ id, range }) => {
      const key = id.toLowerCase();
      if (!known.has(key)) {
        if (known.size >= MAX_PACKAGES) throw new Error(`It brings in more than ${MAX_PACKAGES} packages.`);
        known.set(key, isId(id) ? await versions(id) ?? [] : []);
      }
      const version = lowestMatch(range, known.get(key).map(entry => entry.version));
      return { key, match: known.get(key).find(entry => entry.version === version) };
    };

    const queue = [root];
    while (queue.length > 0) {
      for (const dependency of dependenciesFor(queue.shift(), major) ?? []) {
        const { key, match } = await resolve(dependency);
        if (!match || (found.has(key) && compareVersions(found.get(key).version, match.version) >= 0)) continue;
        found.set(key, match);
        queue.push(match);
      }
    }

    // A second walk over the final versions leaves out what only a replaced version needed.
    const reached = new Set([root]);
    const problems = [];
    for (const entry of reached) {
      const dependencies = dependenciesFor(entry, major);
      if (!dependencies) problems.push(`what ${entry.id} ${entry.version} needs on .NET ${major} isn't clear`);
      for (const dependency of dependencies ?? []) {
        const { key, match } = await resolve(dependency);
        if (match) reached.add(found.get(key));
        else problems.push(`${dependency.id} ${dependency.range} has no match`);
      }
    }
    reached.delete(root);
    return { packages: [...reached].filter(({ id }) => id.toLowerCase() !== root.id.toLowerCase()), problems };
  }

  return { versions, search, archive, bringsIn };
}
