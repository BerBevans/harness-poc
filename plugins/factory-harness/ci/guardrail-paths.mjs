// CI backstop for the guardrail-files hook rule. Fails a PR that changes a guardrail file,
// unless its author is exempt: the people named in EXEMPT_USER_IDS, and Dependabot. It also fails
// any PR, from anyone, that commits a Claude Code local settings file or a factory working file.
// A PR from anyone not exempt also fails if it adds a symlink or a submodule, whatever the path.

import { isGuardrailPath } from '../hooks/rules/guardrail-files.mjs';
import { normalisePath } from '../hooks/lib/paths.mjs';
import { annotation, exemptResult, getJson, incompleteListing, isExempt, runIfMain, runOnPullRequest } from './lib/pull-request.mjs';

const CHECK_NAME = 'guardrail path check';

const FIX =
  'Guardrail files are human-owned and change only through the harness repo. ' +
  'Revert these changes, then comment on the issue to explain what you needed.';

/** Every guardrail path a PR touches. A renamed file counts under its old name and its new one. */
export function guardrailPathsTouched(files) {
  const paths = files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  return [...new Set(paths)].filter(path => isGuardrailPath(normalisePath(path)));
}

// Claude Code's per-user settings file. Its approved and blocked commands can hold secrets in plain
// text, so nobody may commit one, exempt people included.
const LOCAL_SETTINGS = 'settings.local.json';

const LOCAL_SETTINGS_FIX =
  `A ${LOCAL_SETTINGS} file must never be committed: it can hold secrets. Remove it from the PR, ` +
  'add it to .gitignore, and rotate any secret it held. Nobody is exempt from this rule.';

/**
 * Every local settings file a PR adds, changes or renames. Deleting one passes, so a leak can be
 * cleaned up. A rename counts under its old name too, because the content moves with it.
 */
export function localSettingsCommitted(files) {
  const isLocalSettings = path => normalisePath(path).split('/').pop() === LOCAL_SETTINGS;
  const paths = files
    .filter(file => file.status !== 'removed')
    .flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  return [...new Set(paths)].filter(isLocalSettings);
}

// The factory's working folder: the implementer's progress note, so a stopped run can resume, and its
// run outputs. Nothing in it belongs on main, so a PR holding any of it can stay a draft but never
// merge. The build wrapper comes from the harness action at run time and is never committed here.
const FACTORY_FOLDER = '.factory/';

const FACTORY_FIX =
  `Files under ${FACTORY_FOLDER} are the factory's working files and never merge. A draft PR may hold ` +
  'the progress note while work is paused; finish the work and delete them. Nobody is exempt from this rule.';

/**
 * Every factory working file a PR adds, changes or renames into the folder. Deleting one, or renaming
 * it out, passes, so a resumed run's cleanup can merge.
 */
export function factoryFilesCommitted(files) {
  const paths = files.filter(file => file.status !== 'removed').map(file => file.filename);
  return [...new Set(paths)].filter(path => normalisePath(path).startsWith(FACTORY_FOLDER));
}

// A symlink's target is a path the PR chooses, inside the checkout or out of it, so a link at an
// ordinary path can stand in for a guardrail file or read one; a submodule brings in a repo nobody
// reviewed. The files API doesn't give modes, so they come from the head commit's tree.
const SYMLINK_MODE = '120000';
const SUBMODULE_MODE = '160000';

const LINK_FIX =
  'Symlinks and submodules change what the build reads without changing a file the checks can see. ' +
  'Commit the file itself, or ask the owner to add the link.';

/**
 * Every symlink or submodule a PR adds or leaves at a changed path, read from `tree`, the head
 * commit's recursive tree from the API. Returns { problem } when the tree can't settle it: a truncated
 * tree, or a changed path it doesn't hold (the PR moved on between the event and the listing).
 */
export function linksCommitted(files, tree) {
  if (tree.truncated) return { problem: 'The head commit\'s tree is too large for the API to list, so the PR can\'t be checked for symlinks.' };
  const modes = new Map(tree.tree.map(entry => [entry.path, entry.mode]));
  const paths = [...new Set(files.filter(file => file.status !== 'removed').map(file => file.filename))];
  const missing = paths.filter(path => !modes.has(path));
  if (missing.length > 0) return { problem: `${missing[0]} is in the PR's file list but not in its head commit, so the PR changed while it was checked. The next run checks the new commit.` };
  return { links: paths.filter(path => [SYMLINK_MODE, SUBMODULE_MODE].includes(modes.get(path))) };
}

/** Decides the check from data already fetched. Returns { passed, lines }. */
export function evaluate({ author, files, changedFileCount, exemptUserIds, tree }) {
  // Checked before the exemption, so an unlisted file can't hide a local settings file from anyone.
  const incomplete = incompleteListing(files, changedFileCount);
  if (incomplete) return incomplete;

  const committed = localSettingsCommitted(files);
  if (committed.length > 0) {
    const found = committed.map(path => annotation(path, `${path} is Claude Code's local settings file.`));
    return { passed: false, lines: [...found, LOCAL_SETTINGS_FIX] };
  }
  const factoryFiles = factoryFilesCommitted(files);
  if (factoryFiles.length > 0) {
    const found = factoryFiles.map(path => annotation(path, `${path} is a factory working file.`));
    return { passed: false, lines: [...found, FACTORY_FIX] };
  }
  if (isExempt(author, exemptUserIds)) return exemptResult(author, CHECK_NAME);

  const touched = guardrailPathsTouched(files);
  if (touched.length > 0) {
    return { passed: false, lines: [...touched.map(path => annotation(path, `${path} is a guardrail file.`)), FIX] };
  }
  const { problem, links } = linksCommitted(files, tree);
  if (problem) return { passed: false, lines: [`::error::${problem}`] };
  if (links.length > 0) {
    return { passed: false, lines: [...links.map(path => annotation(path, `${path} is a symlink or submodule.`)), LINK_FIX] };
  }
  return { passed: true, lines: ['No guardrail files, symlinks or submodules changed.'] };
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** The head commit's recursive tree, read from the API. Needs contents read. */
export async function fetchTree({ env, sha, fetchImpl }) {
  if (!COMMIT_SHA.test(sha ?? '')) throw new Error(`The PR's head must be a full commit SHA, not "${sha}".`);
  return getJson(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/git/trees/${sha}?recursive=1`, env.GITHUB_TOKEN, fetchImpl);
}

export const run = ({ env, fetchImpl, ...options }) => runOnPullRequest({
  checkName: CHECK_NAME,
  env,
  fetchImpl,
  ...options,
  // The tree is read only for authors the links rule applies to.
  evaluate: async input => evaluate({
    ...input,
    tree: isExempt(input.author, input.exemptUserIds) ? null : await fetchTree({ env, sha: input.head?.sha, fetchImpl }),
  }),
});

await runIfMain(import.meta.url, env => run({ env }));
