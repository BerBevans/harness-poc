import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, factoryFilesCommitted, guardrailPathsTouched, linksCommitted, localSettingsCommitted, run } from '../guardrail-paths.mjs';
import { changed, fakeApi, GUARDRAIL_EXAMPLES, ORDINARY_EXAMPLES } from './helpers.mjs';
import { composeBody } from '../lib/spec-body.mjs';

const OWNER = { login: 'owner', id: 1001, type: 'User' };
const AGENT = { login: 'factory-implementer[bot]', id: 2002, type: 'Bot' };
const DEPENDABOT = { login: 'dependabot[bot]', id: 49699333, type: 'Bot' };
const STRANGER = { login: 'someone', id: 3003, type: 'User' };

// The head commit's tree as the API gives it: every changed file a regular file unless `modes` says otherwise.
const treeOf = (files, modes = {}, truncated = false) => ({
  truncated,
  tree: files.filter(file => file.status !== 'removed').map(file => ({ path: file.filename, mode: modes[file.filename] ?? '100644' })),
});

const check = (author, files, tree = treeOf(files), specCopy = null) =>
  evaluate({ author, files, changedFileCount: files.length, exemptUserIds: [OWNER.id], tree, specCopy });

const HEAD_SHA = 'a'.repeat(40);

// fakeApi for the file list, `tree` for the head commit's tree and `headSha` for the PR read afterwards.
function fakeApiWithTree(files, tree = treeOf(files), { headSha = HEAD_SHA, treeStatus = 200 } = {}) {
  const api = fakeApi(files);
  const serve = (url, status, body) => (api.urls.push(url), { ok: status === 200, status, json: async () => body });
  const fetchImpl = async url => {
    if (url.includes('/git/trees/')) return serve(url, treeStatus, tree);
    if (url.endsWith('/pulls/7')) return serve(url, 200, { head: { sha: headSha } });
    return api.fetchImpl(url);
  };
  return { urls: api.urls, fetchImpl };
}

test('every guardrail path the decisions doc lists is caught', () => {
  assert.deepEqual(guardrailPathsTouched(changed(...GUARDRAIL_EXAMPLES)), GUARDRAIL_EXAMPLES);
});

test('ordinary source, test and doc files are not guardrails', () => {
  assert.deepEqual(guardrailPathsTouched(changed(...ORDINARY_EXAMPLES)), []);
});

test('a guardrail file renamed away counts under its old name', () => {
  const files = [{ filename: 'old.editorconfig.bak', previous_filename: '.editorconfig', status: 'renamed' }];
  assert.deepEqual(guardrailPathsTouched(files), ['.editorconfig']);
});

test('a file renamed into a guardrail path counts under its new name', () => {
  const files = [{ filename: '.github/workflows/x.yml', previous_filename: 'notes/x.yml', status: 'renamed' }];
  assert.deepEqual(guardrailPathsTouched(files), ['.github/workflows/x.yml']);
});

test('a deleted guardrail file counts', () => {
  assert.deepEqual(guardrailPathsTouched([{ filename: 'global.json', status: 'removed' }]), ['global.json']);
});

test('an agent PR touching a guardrail fails, naming each file and what to do', () => {
  const result = check(AGENT, changed('src/Tasks/TaskList.cs', '.editorconfig', 'Directory.Build.props'));
  assert.equal(result.passed, false);
  assert.deepEqual(result.lines.slice(0, 2), [
    '::error file=.editorconfig::.editorconfig is a guardrail file.',
    '::error file=Directory.Build.props::Directory.Build.props is a guardrail file.',
  ]);
  assert.match(result.lines.at(-1), /Revert these changes, then comment on the issue/);
});

test('an agent PR touching no guardrails passes', () => {
  assert.equal(check(AGENT, changed('src/Tasks/TaskList.cs')).passed, true);
});

test('any author not exempt is checked, not just known agent Apps', () => {
  assert.equal(check(STRANGER, changed('.github/workflows/ci.yml')).passed, false);
});

test('the exempt owner may change guardrails', () => {
  const result = check(OWNER, changed('.editorconfig'));
  assert.equal(result.passed, true);
  assert.deepEqual(result.lines, ['owner is exempt from the guardrail path check.']);
});

test('Dependabot may change guardrails', () => {
  assert.equal(check(DEPENDABOT, changed('.github/workflows/ci.yml', 'Directory.Packages.props')).passed, true);
});

test('a user account with Dependabot\'s ID but not a Bot is not exempt', () => {
  assert.equal(check({ ...DEPENDABOT, type: 'User' }, changed('.editorconfig')).passed, false);
});

test('fails closed when not every changed file was listed', () => {
  const files = changed('src/a.cs');
  const result = evaluate({ author: AGENT, files, changedFileCount: 3500, exemptUserIds: [OWNER.id] });
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /Listed 1 of the 3500 changed files/);
});

test('annotation properties escape characters that would break them', () => {
  const result = check(AGENT, changed('.github/a:b,c.yml'));
  assert.equal(result.lines[0], '::error file=.github/a%3Ab%2Cc.yml::.github/a:b,c.yml is a guardrail file.');
});

const actionsEnv = overrides => ({
  GITHUB_EVENT_NAME: 'pull_request_target',
  GITHUB_EVENT_PATH: 'event.json',
  GITHUB_API_URL: 'https://api',
  GITHUB_REPOSITORY: 'o/r',
  GITHUB_TOKEN: 't',
  EXEMPT_USER_IDS: String(OWNER.id),
  ...overrides,
});

const prEvent = (author, changedFiles, sender = author, action = 'opened') =>
  () => ({ action, sender, pull_request: { number: 7, user: author, changed_files: changedFiles, head: { sha: HEAD_SHA } } });

test('a push by an agent to the owner\'s or Dependabot\'s PR is held to the rules', async () => {
  for (const opener of [OWNER, DEPENDABOT]) {
    const result = await run({ env: actionsEnv(), readEvent: prEvent(opener, 1, AGENT, 'synchronize'), fetchImpl: fakeApiWithTree(changed('.editorconfig')).fetchImpl });
    assert.equal(result.passed, false, opener.login);
  }
});

test('the owner\'s own push, or the owner labelling an agent\'s PR, changes nothing', async () => {
  const owners = await run({ env: actionsEnv(), readEvent: prEvent(OWNER, 1, OWNER, 'synchronize'), fetchImpl: fakeApiWithTree(changed('.editorconfig')).fetchImpl });
  assert.equal(owners.passed, true);
  const agents = await run({ env: actionsEnv(), readEvent: prEvent(AGENT, 1, OWNER, 'labeled'), fetchImpl: fakeApiWithTree(changed('.editorconfig')).fetchImpl });
  assert.equal(agents.passed, false);
});

test('an event with no sender doesn\'t keep the owner\'s exemption', async () => {
  const result = await run({ env: actionsEnv(), readEvent: prEvent(OWNER, 1, null), fetchImpl: fakeApiWithTree(changed('.editorconfig')).fetchImpl });
  assert.equal(result.passed, false);
});

test('run checks the PR from the event against the API file list and the head commit\'s tree', async () => {
  const api = fakeApiWithTree(changed('src/a.cs'));
  const result = await run({ env: actionsEnv(), readEvent: prEvent(AGENT, 1), fetchImpl: api.fetchImpl });
  assert.equal(result.passed, true);
  assert.deepEqual(api.urls, ['https://api/repos/o/r/pulls/7/files?per_page=100&page=1',
    `https://api/repos/o/r/git/trees/${HEAD_SHA}?recursive=1`, 'https://api/repos/o/r/pulls/7']);
});

test('run fails closed when the PR moved on while its files and tree were read', async () => {
  const api = fakeApiWithTree(changed('src/a.props'), undefined, { headSha: 'b'.repeat(40) });
  await assert.rejects(run({ env: actionsEnv(), readEvent: prEvent(AGENT, 1), fetchImpl: api.fetchImpl }),
    new RegExp(`The PR moved from ${HEAD_SHA} to ${'b'.repeat(40)} while it was checked`));
});

test('run fails a changed path the head commit\'s tree lacks', async () => {
  const api = fakeApiWithTree(changed('src/a.cs', 'src/b.cs'), treeOf(changed('src/a.cs')));
  const result = await run({ env: actionsEnv(), readEvent: prEvent(AGENT, 2), fetchImpl: api.fetchImpl });
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /^::error::src\/b\.cs is in the PR's file list but not in its head commit.*or re-run this check\.$/);
});

test('run fails an agent\'s symlink found in the head commit\'s tree', async () => {
  const files = changed('src/a.props');
  const api = fakeApiWithTree(files, treeOf(files, { 'src/a.props': '120000' }));
  const result = await run({ env: actionsEnv(), readEvent: prEvent(AGENT, 1), fetchImpl: api.fetchImpl });
  assert.equal(result.passed, false);
  assert.equal(result.lines[0], '::error file=src/a.props::src/a.props is a symlink or submodule.');
});

test('run doesn\'t read the tree for an exempt author', async () => {
  const api = fakeApiWithTree(changed('src/a.cs'));
  const result = await run({ env: actionsEnv(), readEvent: prEvent(OWNER, 1), fetchImpl: api.fetchImpl });
  assert.equal(result.passed, true);
  assert.equal(api.urls.length, 1);
});

test('run refuses a head that isn\'t a full commit SHA, so the tree URL can\'t be steered', async () => {
  const readEvent = () => ({ ...prEvent(AGENT, 1)(), pull_request: { number: 7, user: AGENT, changed_files: 1, head: { sha: 'main/../x' } } });
  await assert.rejects(run({ env: actionsEnv(), readEvent, fetchImpl: fakeApiWithTree(changed('src/a.cs')).fetchImpl }),
    /head must be a full commit SHA, not "main\/\.\.\/x"/);
});

test('run fails closed when the tree can\'t be read, naming the permission it needs', async () => {
  const api = fakeApiWithTree(changed('src/a.cs'), undefined, { treeStatus: 403 });
  await assert.rejects(run({ env: actionsEnv(), readEvent: prEvent(AGENT, 1), fetchImpl: api.fetchImpl }),
    /GitHub API returned 403 .* Reading the head commit's tree needs contents: read/);
});

test('an added or changed symlink or submodule fails a PR not exempt, at any path', () => {
  const files = [
    { filename: 'src/link.props', status: 'added' },
    { filename: 'vendor/lib', status: 'added' },
    { filename: 'docs/readme-link.md', status: 'modified' },
    { filename: 'src/moved.cs', previous_filename: 'src/old.cs', status: 'renamed' },
    { filename: 'src/plain.cs', status: 'added' },
  ];
  const tree = treeOf(files, { 'src/link.props': '120000', 'vendor/lib': '160000', 'docs/readme-link.md': '120000', 'src/moved.cs': '120000' });
  const result = check(STRANGER, files, tree);
  assert.equal(result.passed, false);
  assert.deepEqual(result.lines.slice(0, -1), ['src/link.props', 'vendor/lib', 'docs/readme-link.md', 'src/moved.cs']
    .map(path => `::error file=${path}::${path} is a symlink or submodule.`));
  assert.match(result.lines.at(-1), /Commit the file itself, or ask the owner to add the link/);
});

test('deleting a symlink, or replacing one with a regular file, passes', () => {
  const files = [{ filename: 'src/gone.props', status: 'removed' }, { filename: 'src/now-a-file.props', status: 'changed' }];
  assert.equal(check(AGENT, files).passed, true);
});

test('the exempt owner may add a symlink', () => {
  const files = changed('src/link.props');
  assert.equal(check(OWNER, files, treeOf(files, { 'src/link.props': '120000' })).passed, true);
});

test('a guardrail change is reported before a symlink', () => {
  const files = changed('.editorconfig', 'src/link.props');
  const result = check(AGENT, files, treeOf(files, { 'src/link.props': '120000' }));
  assert.match(result.lines[0], /\.editorconfig is a guardrail file/);
});

test('a truncated tree fails closed', () => {
  const files = changed('src/a.cs');
  const result = check(AGENT, files, treeOf(files, {}, true));
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /too large for the API to list/);
});

test('a changed path missing from the head commit\'s tree fails closed', () => {
  assert.deepEqual(linksCommitted(changed('src/a.cs', 'src/b.cs'), treeOf(changed('src/a.cs'))),
    { problem: 'src/b.cs is in the PR\'s file list but not in its head commit, so the PR changed while it was checked. The next push\'s run checks the new commit, or re-run this check.' });
});

test('a symlink elsewhere in the tree that the PR doesn\'t touch is not its concern', () => {
  const tree = { truncated: false, tree: [{ path: 'src/a.cs', mode: '100644' }, { path: 'old-link', mode: '120000' }] };
  assert.deepEqual(linksCommitted(changed('src/a.cs'), tree), { links: [] });
});

test('run refuses the pull_request event, where a PR could edit the check out', async () => {
  await assert.rejects(
    run({ env: actionsEnv({ GITHUB_EVENT_NAME: 'pull_request' }), readEvent: prEvent(AGENT, 1), fetchImpl: fakeApi([]).fetchImpl }),
    /must run on pull_request_target, not pull_request/);
});

test('run refuses to start without an exempt list', async () => {
  await assert.rejects(
    run({ env: actionsEnv({ EXEMPT_USER_IDS: '' }), readEvent: prEvent(AGENT, 1), fetchImpl: fakeApi([]).fetchImpl }),
    /EXEMPT_USER_IDS is empty/);
});

test('a local settings file is caught at any depth and in any casing', () => {
  const paths = ['.claude/settings.local.json', 'src/App/.claude/Settings.Local.JSON', 'settings.local.json'];
  assert.deepEqual(localSettingsCommitted(changed(...paths)), paths);
});

test('similar names are not local settings files', () => {
  const paths = ['.claude/settings.json', 'src/App/appsettings.local.json', 'docs/settings.local.json.md'];
  assert.deepEqual(localSettingsCommitted(changed(...paths)), []);
});

test('a local settings file renamed away counts under its old name, since its content moves', () => {
  const files = [{ filename: 'notes/config.json', previous_filename: '.claude/settings.local.json', status: 'renamed' }];
  assert.deepEqual(localSettingsCommitted(files), ['.claude/settings.local.json']);
});

test('the owner may delete a local settings file, so a leak can be cleaned up', () => {
  const files = [{ filename: '.claude/settings.local.json', status: 'removed' }];
  assert.equal(check(OWNER, files).passed, true);
  // .claude/ is a guardrail folder, so an agent's deletion still fails as a guardrail change.
  assert.match(check(AGENT, files).lines[0], /is a guardrail file/);
});

test('nobody is exempt from the local settings rule, the owner and Dependabot included', () => {
  for (const author of [OWNER, DEPENDABOT, AGENT]) {
    const result = check(author, changed('src/a.cs', '.claude/settings.local.json'));
    assert.equal(result.passed, false, author.login);
    assert.deepEqual(result.lines, [
      "::error file=.claude/settings.local.json::.claude/settings.local.json is Claude Code's local settings file.",
      'A settings.local.json file must never be committed: it can hold secrets. Remove it from the PR, ' +
        'add it to .gitignore, and rotate any secret it held. Nobody is exempt from this rule.',
    ]);
  }
});

test('an exempt author still fails closed when not every changed file was listed', () => {
  const result = evaluate({ author: OWNER, files: changed('src/a.cs'), changedFileCount: 3500, exemptUserIds: [OWNER.id] });
  assert.equal(result.passed, false);
});

test('the progress note and run outputs are factory working files, in any casing', () => {
  const paths = ['.factory/progress.md', '.factory/run/outcome.json', '.Factory/Run/pr.md'];
  assert.deepEqual(factoryFilesCommitted(changed(...paths)), paths);
});

test('similar names outside the root factory folder are not factory working files', () => {
  const paths = ['docs/.factory/progress.md', '.factory.md', 'factory/progress.md', 'docs/specs/35-storage.md'];
  assert.deepEqual(factoryFilesCommitted(changed(...paths)), []);
});

test('a file renamed into the factory folder counts under its new name', () => {
  const files = [{ filename: '.factory/progress.md', previous_filename: 'notes.md', status: 'renamed' }];
  assert.deepEqual(factoryFilesCommitted(files), ['.factory/progress.md']);
});

test('deleting a factory working file or renaming it out passes, so a resumed run can merge', () => {
  const files = [
    { filename: '.factory/progress.md', status: 'removed' },
    { filename: 'docs/progress.md', previous_filename: '.factory/run/pr.md', status: 'renamed' },
  ];
  assert.deepEqual(factoryFilesCommitted(files), []);
  assert.equal(check(AGENT, [...files, ...changed('src/a.cs')]).passed, true);
});

test('nobody is exempt from the factory files rule, the owner and Dependabot included', () => {
  for (const author of [OWNER, DEPENDABOT, AGENT]) {
    const result = check(author, changed('src/a.cs', '.factory/progress.md'));
    assert.equal(result.passed, false, author.login);
    assert.deepEqual(result.lines, [
      '::error file=.factory/progress.md::.factory/progress.md is a factory working file.',
      'Files under .factory/ are the factory\'s working files and never merge. A draft PR may hold ' +
        'the progress note while work is paused; finish the work and delete them. Nobody is exempt from this rule.',
    ]);
  }
});

// The spec copy rule. The issue's spec is the body above the original request.
const SPEC = '# Storage and the house\n\n- Given a house, it is stored.\n';
const ISSUE_BODY = composeBody(SPEC.trimEnd(), 'Store the house somewhere.');
const COPY = 'docs/specs/35-storage-and-the-house.md';
const FACTORY_HEAD = { ref: 'factory/issue-35', sha: HEAD_SHA, repo: { full_name: 'o/r' } };
const BLOB_SHA = 'c'.repeat(40);

const ownCopy = (text = SPEC, mode = '100644') => ({ issue: '35', spec: SPEC, copies: [{ path: COPY, mode, sha: BLOB_SHA, text }] });
const checkSpecs = (files, specCopy) => check(AGENT, files, treeOf(files), specCopy);

test('a factory PR whose copy matches the issue\'s spec passes', () => {
  assert.equal(checkSpecs([{ filename: COPY, status: 'added' }], ownCopy()).passed, true);
  assert.equal(checkSpecs(changed('src/a.cs'), ownCopy(SPEC.replace(/\n/g, '\r\n'))).passed, true, 'line endings aside');
});

test('a copy that differs from the issue\'s spec by one line fails, naming the file', () => {
  const result = checkSpecs([{ filename: COPY, status: 'added' }], ownCopy(SPEC.replace('is stored', 'may be stored')));
  assert.equal(result.passed, false);
  assert.equal(result.lines[0], `::error file=${COPY}::${COPY} differs from issue #35's current spec.`);
  assert.match(result.lines.at(-1), /restore it and leave docs\/specs\/ alone/);
});

test('a copy that is a symlink, or an issue with no spec, fails', () => {
  assert.equal(checkSpecs(changed('src/a.cs'), ownCopy(SPEC, '120000')).lines[0], `::error file=${COPY}::${COPY} must be a regular file, not mode 120000.`);
  const result = checkSpecs(changed('src/a.cs'), { ...ownCopy(), spec: null });
  assert.match(result.lines[0], /Issue #35 has no spec to compare/);
});

test('a factory branch with no copy, or two, fails', () => {
  for (const copies of [[], [{ path: COPY, mode: '100644' }, { path: 'docs/specs/35-other.md', mode: '100644' }]]) {
    const result = checkSpecs(changed('src/a.cs'), { issue: '35', spec: null, copies });
    assert.equal(result.lines[0], `::error::The head commit holds ${copies.length} spec copies for #35; a factory branch must hold exactly one.`);
  }
});

test('any other change under docs/specs/ fails, renames counted both ways and in any casing', () => {
  const files = [
    { filename: 'docs/specs/12-merged-earlier.md', status: 'modified' },
    { filename: 'Docs/Specs/notes.md', status: 'added' },
    { filename: 'docs/old.md', previous_filename: 'docs/specs/13-gone.md', status: 'renamed' },
    { filename: 'docs/specs/14-old.md', status: 'removed' },
    { filename: COPY, status: 'added' },
  ];
  const result = checkSpecs(files, ownCopy());
  assert.equal(result.passed, false);
  assert.deepEqual(result.lines.slice(0, -1).map(line => /file=([^:]+)::/.exec(line)[1]),
    ['docs/specs/12-merged-earlier.md', 'Docs/Specs/notes.md', 'docs/specs/13-gone.md', 'docs/specs/14-old.md']);
});

test('off a factory branch, any change under docs/specs/ fails and no copy is needed', () => {
  assert.equal(checkSpecs(changed('src/a.cs'), null).passed, true);
  assert.equal(checkSpecs([{ filename: COPY, status: 'added' }], null).passed, false);
});

test('the exempt owner may change docs/specs/', () => {
  assert.equal(check(OWNER, changed('docs/specs/12-merged-earlier.md'), undefined, null).passed, true);
});

// A fake API for a factory PR: its files, the head tree, the PR, the issue and the copy's blob.
function factoryApi(files, { tree = treeOf(files), body = ISSUE_BODY, copyText = SPEC, encoding = 'base64', issueStatus = 200 } = {}) {
  const api = fakeApiWithTree(files, tree);
  const fetchImpl = async url => {
    if (url.endsWith('/issues/35')) return (api.urls.push(url), { ok: issueStatus === 200, status: issueStatus, json: async () => ({ body }) });
    if (url.includes('/git/blobs/')) {
      api.urls.push(url);
      return { ok: true, status: 200, json: async () => ({ encoding, content: Buffer.from(copyText).toString('base64') }) };
    }
    return api.fetchImpl(url);
  };
  return { urls: api.urls, fetchImpl };
}
const factoryEvent = files => () => ({ action: 'synchronize', sender: AGENT, pull_request: { number: 7, user: AGENT, changed_files: files.length, head: FACTORY_HEAD } });
const factoryTree = (files, extra = []) => ({ truncated: false, tree: [...treeOf(files).tree.map(entry => ({ ...entry, sha: entry.path === COPY ? BLOB_SHA : 'd'.repeat(40) })), ...extra] });

test('run reads the issue and the copy\'s blob on a factory branch, and passes a matching copy', async () => {
  const files = [{ filename: COPY, status: 'added' }, { filename: 'src/a.cs', status: 'added' }];
  const api = factoryApi(files, { tree: factoryTree(files) });
  const result = await run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl });
  assert.equal(result.passed, true, result.lines.join('\n'));
  assert.deepEqual(api.urls.slice(-2), ['https://api/repos/o/r/issues/35', `https://api/repos/o/r/git/blobs/${BLOB_SHA}`]);
});

test('run fails a copy weakened on the branch', async () => {
  const files = [{ filename: COPY, status: 'added' }];
  const api = factoryApi(files, { tree: factoryTree(files), copyText: SPEC.replace('it is stored', 'it may be stored') });
  const result = await run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl });
  assert.equal(result.passed, false);
  assert.match(result.lines[0], /differs from issue #35's current spec/);
});

test('run fails a factory branch that deleted its copy, without reading the issue', async () => {
  const files = changed('src/a.cs');
  const api = factoryApi(files, { tree: factoryTree(files) });
  const result = await run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl });
  assert.match(result.lines[0], /holds 0 spec copies for #35/);
  assert.equal(api.urls.some(url => url.includes('/issues/')), false);
});

test('run counts a copy already on main, unchanged by the PR', async () => {
  const files = changed('src/a.cs');
  const api = factoryApi(files, { tree: factoryTree(files, [{ path: COPY, mode: '100644', sha: BLOB_SHA }]) });
  assert.equal((await run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl })).passed, true);
});

test('a factory branch from a fork is not a factory branch, so its copy fails as a docs/specs change', async () => {
  const files = [{ filename: COPY, status: 'added' }];
  const api = factoryApi(files, { tree: factoryTree(files) });
  const readEvent = () => ({ ...factoryEvent(files)(), pull_request: { number: 7, user: AGENT, changed_files: 1, head: { ...FACTORY_HEAD, repo: { full_name: 'fork/r' } } } });
  const result = await run({ env: actionsEnv(), readEvent, fetchImpl: api.fetchImpl });
  assert.match(result.lines[0], /is under docs\/specs\//);
});

test('run fails closed on a factory branch whose tree the API truncated', async () => {
  const files = changed('src/a.cs');
  const api = factoryApi(files, { tree: { ...factoryTree(files, [{ path: COPY, mode: '100644', sha: BLOB_SHA }]), truncated: true } });
  await assert.rejects(run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl }),
    /tree is too large for the API to list, so the spec copy can't be checked/);
});

test('run fails closed on a blob the API returns in another encoding', async () => {
  const files = [{ filename: COPY, status: 'added' }];
  const api = factoryApi(files, { tree: factoryTree(files), encoding: 'utf-8' });
  await assert.rejects(run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl }), /as utf-8, not base64/);
});

test('run names issues: read when the issue can\'t be read', async () => {
  const files = [{ filename: COPY, status: 'added' }];
  const api = factoryApi(files, { tree: factoryTree(files), issueStatus: 403 });
  await assert.rejects(run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl }),
    /returned 403 .* Checking the spec copy needs issues: read/);
});

test('run doesn\'t read a submodule or folder at the copy\'s path as a blob', async () => {
  for (const mode of ['160000', '040000']) {
    const files = changed('src/a.cs');
    const api = factoryApi(files, { tree: factoryTree(files, [{ path: COPY, mode, sha: BLOB_SHA }]) });
    const result = await run({ env: actionsEnv(), readEvent: factoryEvent(files), fetchImpl: api.fetchImpl });
    assert.equal(result.lines[0], `::error file=${COPY}::${COPY} must be a regular file, not mode ${mode}.`);
    assert.equal(api.urls.some(url => url.includes('/git/blobs/') || url.includes('/issues/')), false, mode);
  }
});
