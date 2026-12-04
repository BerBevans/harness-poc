// CI backstop for the guardrail-files hook rule. Fails a PR that changes a guardrail file,
// unless its author is exempt: the people named in EXEMPT_USER_IDS, and Dependabot. It also fails
// any PR, from anyone, that commits a Claude Code local settings file or a factory working file.
// A PR from anyone not exempt also fails if it adds a symlink or a submodule, whatever the path, or
// changes anything under docs/specs/ but its own spec copy, which must match the issue's spec.

import { isGuardrailPath } from '../hooks/rules/guardrail-files.mjs';
import { normalisePath } from '../hooks/lib/paths.mjs';
import { annotation, exemptResult, getJson, incompleteListing, isExempt, runIfMain, runOnPullRequest } from './lib/pull-request.mjs';
import { normaliseSpec, specFromBody } from './lib/spec-body.mjs';
import { specCopyPattern } from './pr-size.mjs';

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
  if (missing.length > 0) return { problem: `${missing[0]} is in the PR's file list but not in its head commit, so the PR changed while it was checked. The next push's run checks the new commit, or re-run this check.` };
  return { links: paths.filter(path => [SYMLINK_MODE, SUBMODULE_MODE].includes(modes.get(path))) };
}

// The specs folder holds each issue's spec as it merged with its code, so the repo records what was
// built against what. Only the implementer's own copy may change there, and only to match the issue.
const SPECS_FOLDER = 'docs/specs/';
const REGULAR_FILE_MODE = '100644';

const SPEC_FIX =
  'The spec copy is the workflow\'s, written from the issue: restore it and leave docs/specs/ alone. ' +
  'If the issue\'s spec changed since the copy was made, the next implementer run updates it.';

/**
 * The spec rule's failures, as job-log lines: any changed path under docs/specs/ but the branch's own
 * copy, and on a factory branch, a head commit that doesn't hold exactly one copy matching the issue's
 * current spec. `specCopy` is null off a factory branch, else { issue, spec, copies }, each copy being
 * { path, mode, text } from the head commit (text only when there is exactly one).
 */
export function specCopyProblems(files, specCopy) {
  const lines = [];
  const own = specCopy?.copies.length === 1 ? specCopy.copies[0] : null;
  if (specCopy && !own) {
    lines.push(`::error::The head commit holds ${specCopy.copies.length} spec copies for #${specCopy.issue}; a factory branch must hold exactly one.`);
  } else if (own && own.mode === REGULAR_FILE_MODE && specCopy.spec === null) {
    lines.push(annotation(own.path, `Issue #${specCopy.issue} has no spec to compare ${own.path} with.`));
  } else if (own && own.mode !== REGULAR_FILE_MODE) {
    lines.push(annotation(own.path, `${own.path} must be a regular file, not mode ${own.mode}.`));
  } else if (own && normaliseSpec(own.text) !== specCopy.spec) {
    lines.push(annotation(own.path, `${own.path} differs from issue #${specCopy.issue}'s current spec.`));
  }
  const paths = [...new Set(files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean)))];
  const others = paths.filter(path => normalisePath(path).startsWith(SPECS_FOLDER) && path !== own?.path);
  lines.push(...others.map(path => annotation(path, `${path} is under ${SPECS_FOLDER}, which holds the specs as they merged.`)));
  return lines.length > 0 ? [...lines, SPEC_FIX] : [];
}

/** Decides the check from data already fetched. Returns { passed, lines }. */
export function evaluate({ author, files, changedFileCount, exemptUserIds, tree, specCopy = null }) {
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
  const specProblems = specCopyProblems(files, specCopy);
  if (specProblems.length > 0) return { passed: false, lines: specProblems };
  const { problem, links } = linksCommitted(files, tree);
  if (problem) return { passed: false, lines: [`::error::${problem}`] };
  if (links.length > 0) {
    return { passed: false, lines: [...links.map(path => annotation(path, `${path} is a symlink or submodule.`)), LINK_FIX] };
  }
  return { passed: true, lines: ['No guardrail files, symlinks or submodules changed, and no specs but a copy that matches its issue.'] };
}

const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** The head commit's recursive tree, read from the API. Needs contents read. */
export async function fetchTree({ env, sha, fetchImpl }) {
  if (!COMMIT_SHA.test(sha ?? '')) throw new Error(`The PR's head must be a full commit SHA, not "${sha}".`);
  try {
    return await getJson(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/git/trees/${sha}?recursive=1`, env.GITHUB_TOKEN, fetchImpl);
  } catch (error) {
    throw new Error(`${error.message} Reading the head commit's tree needs contents: read in the workflow's permissions.`);
  }
}

/**
 * Fails closed unless the PR's head is still the event's after the file list and the tree were read.
 * The list is the PR as it is now and the tree is the event's commit, so a push in between could turn
 * a listed file into a symlink that this run reads as a regular file.
 */
export async function checkHeadUnchanged({ env, number, sha, fetchImpl }) {
  const pr = await getJson(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/pulls/${number}`, env.GITHUB_TOKEN, fetchImpl);
  if (pr.head?.sha !== sha) {
    throw new Error(`The PR moved from ${sha} to ${pr.head?.sha} while it was checked. The next push's run checks the new commit, or re-run this check.`);
  }
}

/**
 * The spec rule's input from the head commit's tree, the issue and the copy's blob, or null off a
 * factory branch. Needs issues read and contents read.
 */
export async function readSpecCopy({ env, head, tree, fetchImpl }) {
  const copy = specCopyPattern(head, env.GITHUB_REPOSITORY);
  if (!copy) return null;
  if (tree.truncated) throw new Error('The head commit\'s tree is too large for the API to list, so the spec copy can\'t be checked.');
  const api = `${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}`;
  const copies = tree.tree.filter(entry => copy.pattern.test(entry.path)).map(({ path, mode, sha }) => ({ path, mode, sha }));
  // A copy that isn't a regular file fails on its mode, so its SHA (a commit's or a tree's) isn't read as a blob.
  if (copies.length !== 1 || copies[0].mode !== REGULAR_FILE_MODE) return { issue: copy.issue, spec: null, copies };
  const read = async (url, permission) => {
    try {
      return await getJson(url, env.GITHUB_TOKEN, fetchImpl);
    } catch (error) {
      throw new Error(`${error.message} Checking the spec copy needs ${permission} in the workflow's permissions.`);
    }
  };
  const spec = specFromBody((await read(`${api}/issues/${copy.issue}`, 'issues: read')).body);
  const blob = await read(`${api}/git/blobs/${copies[0].sha}`, 'contents: read');
  if (blob.encoding !== 'base64') throw new Error(`The API returned ${copies[0].path} as ${blob.encoding}, not base64.`);
  return { issue: copy.issue, spec, copies: [{ ...copies[0], text: Buffer.from(blob.content, 'base64').toString('utf8') }] };
}

export const run = ({ env, fetchImpl, ...options }) => runOnPullRequest({
  checkName: CHECK_NAME,
  env,
  fetchImpl,
  ...options,
  // The tree is read only for authors the links rule applies to, after the file list.
  evaluate: async input => {
    if (isExempt(input.author, input.exemptUserIds)) return evaluate({ ...input, tree: null });
    const tree = await fetchTree({ env, sha: input.head?.sha, fetchImpl });
    await checkHeadUnchanged({ env, number: input.number, sha: input.head.sha, fetchImpl });
    return evaluate({ ...input, tree, specCopy: await readSpecCopy({ env, head: input.head, tree, fetchImpl }) });
  },
});

await runIfMain(import.meta.url, env => run({ env }));
