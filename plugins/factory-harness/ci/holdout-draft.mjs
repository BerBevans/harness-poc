// Drafts a product issue's holdout scenarios in the private holdout repo. It runs in that repo's
// Actions, so a draft never passes through the public repo: `prepare` reads the public spec and any
// current draft and writes the agent's input, then `post` checks the agent's files and puts them in a PR.
//
// The owner approves scenarios by merging that PR. After that, a run the product's spec workflow asked
// for changes nothing: the owner starts a redraft by hand. A redraft starts from the current file, the
// owner's own edits included, and fails rather than overwrite an edit made while the agent ran. On an open
// PR it comments which scenarios it added, changed or removed, so it can't undo an edit unseen.
//
// Usage: node holdout-draft.mjs prepare|post <run folder> <state file>
// The state file carries what prepare read to post, so keep it where the agent can't write. When post is
// a job of its own the file travels as an artifact, which the agent's job could replace, so prepare gives
// its hash as an output and post refuses any other file.
// Environment: GITHUB_API_URL, GITHUB_REPOSITORY (the holdout repo), GITHUB_REPOSITORY_OWNER, GITHUB_TOKEN
// (contents and pull requests write there), PRODUCT_REPOSITORY (public, owner/name), ISSUE_NUMBER; for
// prepare, OWNER_USER_IDS, AUTOMATIC (true when the spec workflow asked) and GITHUB_OUTPUT, which gets
// run=true|false and state-hash; for post, AGENT_OUTCOME and SECRET_VALUES, as for spec-post.mjs, and in a
// job of its own STATE_HASH and WITHHELD (from pack-files.mjs, or lost).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scenariosPath } from './lib/holdout-files.mjs';
import { BASE, holdoutRepo, issueNumber, readSpec } from './lib/holdout-repo.mjs';
import { annotation, runIfMain } from './lib/pull-request.mjs';
import { findSecrets, knownSecrets, WITHHELD } from './spec-post.mjs';

export const MAX_SCENARIOS = 5;
const MAX_TEXT = 20000;
// Shorter quotes, such as "the list", would match almost any spec.
const MIN_QUOTE = 15;
const AGENT_FILES = ['input.md', 'scenarios.md', 'gaps.md'];

const branchFor = issue => `scenarios/issue-${issue}`;
const hash = text => createHash('sha256').update(text).digest('hex');

const headings = text => [...text.matchAll(/^### (\d+)\. \S.*$/gm)];

export const buildInput = ({ issue, title, spec, current }) => [
  `# Product issue #${issue}: ${title}`, '', '## The public spec', '', spec.trim(), '',
  '## The current holdout scenarios', '', current?.trim() ?? '(None yet.)', '',
].join('\n');

const sections = text => {
  const found = headings(text);
  return new Map(found.map((match, i) => [match[1], text.slice(match.index, found[i + 1]?.index).trim()]));
};

/** Which scenarios a redraft added, changed or removed, by number, as a comment for the owner. */
export function changeNote(before, after) {
  const [was, is] = [sections(before), sections(after)];
  const list = (label, numbers) => (numbers.length > 0 ? [`- ${label}: ${numbers.join(', ')}`] : []);
  const intro = text => text.slice(0, headings(text)[0]?.index).trim();
  const lines = [
    ...list('Added', [...is.keys()].filter(n => !was.has(n))),
    ...list('Changed', [...is.keys()].filter(n => was.has(n) && was.get(n) !== is.get(n))),
    ...list('Removed', [...was.keys()].filter(n => !is.has(n))),
    ...(intro(before) === intro(after) ? [] : ['- Changed: the text outside the numbered scenarios']),
  ];
  return ['The scenarios were redrafted. Check that your own edits are still there.', '', ...(lines.length > 0 ? lines : ['- Only spacing changed.'])].join('\n');
}

/** Reads the spec and any current draft. Resolves to { passed, lines, run, stateHash } and writes the last two to GITHUB_OUTPUT. */
export async function prepare(options) {
  const result = await prepareDraft(options);
  if (options.env.GITHUB_OUTPUT) fs.appendFileSync(options.env.GITHUB_OUTPUT, `run=${result.run}\nstate-hash=${result.stateHash ?? ''}\n`);
  return result;
}

async function prepareDraft({ dir, stateFile, env, fetchImpl = fetch }) {
  const issue = issueNumber(env.ISSUE_NUMBER);
  const { title, spec } = await readSpec({ env, issue, fetchImpl });
  const repo = holdoutRepo({ env, fetchImpl });
  const pr = await repo.openPr(branchFor(issue));
  const file = await repo.getOrNull(`contents/${scenariosPath(issue)}?ref=${pr ? branchFor(issue) : BASE}`);
  if (env.AUTOMATIC === 'true' && file && !pr) {
    return { passed: true, run: false, lines: [`Not drafting: the owner has approved the scenarios for #${issue}. Run the workflow by hand to redraft them.`] };
  }

  const current = file && Buffer.from(file.content, 'base64').toString('utf8');
  const state = { issue, title, spec, current, fileSha: file?.sha ?? null, pr: pr?.number ?? null };
  const saved = JSON.stringify(state);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, saved);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'input.md'), buildInput(state));
  return { passed: true, run: true, stateHash: hash(saved), lines: [`Drafting the scenarios for #${issue}${current ? ', starting from the current ones' : ''}.`] };
}

// Quotes are compared without Markdown emphasis, line wrapping, curly quotes, or the backslash the
// drafter puts before a quotation mark inside its own.
const plain = text => text.replace(/[*_`]/g, '').replace(/\\(?=["'“”‘’])/g, '').replace(/[“”]/g, '"').replace(/[‘’]/g, '\'').replace(/\s+/g, ' ').trim();

/** What's wrong with the scenarios, or null. Each must quote a rule from the public spec. */
export function scenarioProblem(text, { spec, current }) {
  if (/^None: \S/.test(text)) return headings(text).length > 0 ? 'it said there are none and then listed some' : null;
  const found = headings(text);
  if (found.length === 0) return 'it wrote no numbered scenarios and no "None:" with a reason';
  // The owner may have added scenarios by hand, and a redraft keeps them.
  const most = Math.max(MAX_SCENARIOS, headings(current ?? '').length);
  if (found.length > most) return `it wrote ${found.length} scenarios, over the limit of ${most}`;
  if (new Set(found.map(match => match[1])).size < found.length) return 'two scenarios have the same number';
  for (const [i, match] of found.entries()) {
    const section = text.slice(match.index, found[i + 1]?.index);
    const missing = ['Given', 'When', 'Then'].find(word => !section.includes(`- **${word}** `));
    if (missing) return `scenario ${match[1]} has no ${missing}`;
    const quote = plain(/^- \*\*Rule:\*\* ["“](.+)["”]\s*$/m.exec(section)?.[1] ?? '');
    if (quote.length < MIN_QUOTE) return `scenario ${match[1]} doesn't quote the rule it tests`;
    if (!plain(spec).includes(quote)) return `scenario ${match[1]} quotes a rule that isn't in the public spec`;
  }
  return null;
}

/** Reads and checks the agent's files. Returns { problem } or { scenarios, gaps }. */
export function readDraft(dir, state, secretValues) {
  const present = fs.readdirSync(dir, { withFileTypes: true });
  if (present.some(entry => !entry.isFile() || !AGENT_FILES.includes(entry.name))) return { problem: 'it wrote something other than its two files' };
  const missing = AGENT_FILES.slice(1).filter(name => !present.some(entry => entry.name === name));
  if (missing.length > 0) return { problem: `it didn't write ${missing.join(' or ')}` };
  const [scenarios, gaps] = AGENT_FILES.slice(1).map(name => fs.readFileSync(path.join(dir, name), 'utf8').trim());
  if (!gaps || scenarios.length > MAX_TEXT || gaps.length > MAX_TEXT) return { problem: 'a file is empty or too long' };
  const secrets = findSecrets(`${scenarios}\n${gaps}`, secretValues);
  if (secrets.length > 0) return { problem: `its output looked like it held ${[...new Set(secrets)].join(' and ')}` };
  const problem = scenarioProblem(scenarios, state);
  return problem ? { problem } : { scenarios, gaps };
}

// The issue's address is in backticks, so GitHub adds no link back from the public issue.
export const prBody = ({ issue, gaps, product }) => [
  `Holdout scenarios for \`${product}\` issue ${issue}. Merging this approves them. Edit or delete any you don't want first.`, '',
  '## Rules the public spec doesn\'t state', '',
  'None of the scenarios test these. To have one tested, comment the rule on the public issue, never the case that showed it up.', '',
  gaps, '',
].join('\n');

/** Checks the draft, then commits it and opens or updates its PR. Resolves to { passed, lines }. */
export async function post({ dir, stateFile, env, fetchImpl = fetch }) {
  const failed = problem => ({ passed: false, lines: [`::error::Nothing was drafted: ${problem}.`] });
  if (env.AGENT_OUTCOME !== 'success') return failed('the agent didn\'t run, failed, was cancelled, timed out or reached its turn cap');
  const withheld = env.WITHHELD ?? 'none';
  if (withheld !== 'none') return failed(`its files weren't handed over (${Object.hasOwn(WITHHELD, withheld) ? withheld : 'lost'}), as the log of its job or this one says`);
  const saved = fs.readFileSync(stateFile, 'utf8');
  if (env.STATE_HASH !== undefined && hash(saved) !== env.STATE_HASH) return failed('what the first job read was changed on its way here');
  const state = JSON.parse(saved);
  const draft = readDraft(dir, state, knownSecrets(env.SECRET_VALUES));
  if (draft.problem) return failed(draft.problem);

  const { issue, title, current, fileSha, pr } = state;
  const branch = branchFor(issue);
  const text = `# Holdout scenarios for issue ${issue}: ${title}\n\n${draft.scenarios}\n`;
  const body = prBody({ issue, gaps: draft.gaps, product: env.PRODUCT_REPOSITORY });
  const changed = text !== current;
  if (!changed && !pr) {
    if (/^None\.?$/.test(draft.gaps)) return { passed: true, lines: ['The approved scenarios still fit the spec, so there is nothing to change.'] };
    return { passed: false, lines: [annotation(null, `The approved scenarios still fit, but the spec doesn't state these rules:\n${draft.gaps}`)] };
  }

  const repo = holdoutRepo({ env, fetchImpl });
  if (pr && (await repo.get(`pulls/${pr}`)).state !== 'open') {
    return failed(`PR #${pr} was merged or closed while the agent ran`);
  }
  if (!pr) {
    // Starting the branch again would throw away the owner's edits, if only this job was run again.
    const opened = await repo.openPr(branch);
    if (opened) return failed(`PR #${opened.number} is already open and may hold your edits. Run the whole workflow again to redraft it`);
    await repo.startBranch(branch);
  }
  if (changed) {
    // With the old file's sha, GitHub refuses the write if the file has changed since prepare read it.
    await repo.send('PUT', `contents/${scenariosPath(issue)}`, {
      message: `${current ? 'Redraft' : 'Draft'} the holdout scenarios for issue ${issue}`,
      content: Buffer.from(text).toString('base64'), branch, ...(fileSha ? { sha: fileSha } : {}),
    });
  }
  if (pr) {
    await repo.send('PATCH', `pulls/${pr}`, { body });
    if (changed) await repo.send('POST', `issues/${pr}/comments`, { body: changeNote(current ?? '', text) });
    return { passed: true, lines: [`Updated PR #${pr}.`] };
  }
  const opened = await repo.openNewPr({ title: `Holdout scenarios for issue ${issue}`, branch, body });
  return { passed: true, lines: [`Opened PR #${opened}.`] };
}

await runIfMain(import.meta.url, async env => {
  const [mode, dir, stateFile] = process.argv.slice(2);
  if (!['prepare', 'post'].includes(mode) || !dir || !stateFile) throw new Error('Usage: holdout-draft.mjs prepare|post <run folder> <state file>');
  if (mode === 'post') return post({ dir, stateFile, env });
  return prepare({ dir, stateFile, env });
});
