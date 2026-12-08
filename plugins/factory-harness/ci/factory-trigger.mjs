// Decides whether an issue event starts a factory agent run, and builds the agent's input.
//
// Only the owner starts a run: by applying the role's label, or, for a role that takes replies, by
// commenting on an issue that has the label. The input comes from the API at run time, not from the
// event payload, and holds only text the owner or one of the factory's Apps wrote, so nobody else's
// words reach the agent. Every factory App counts, not only the role's own, so the spec agent reads
// the questions a blocked implementer asked. The issue must have been opened by the owner, since its
// author can edit its body.
//
// The owner can approve an issue's size above the usual aims with the size-approved label. It counts
// only if an owner was the last to apply it, read from the issue's events. The spec agent then may
// call a spec complete up to the PR size limit, and the implementer's stop moves up to that limit.
//
// Usage: node factory-trigger.mjs <role> <input file>
// Environment: OWNER_USER_IDS, FACTORY_APP_SLUGS (comma-separated, such as berbevans-factory-spec),
// GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (issues read),
// GITHUB_OUTPUT.
// Writes run=true, issue=<number> and size-approved=true|false to GITHUB_OUTPUT when the run should
// start, else run=false.

import fs from 'node:fs';
import path from 'node:path';
import { fetchIssueEvents, labelAppliedBy } from './lib/override-label.mjs';
import { getJson, parseUserIds, runIfMain } from './lib/pull-request.mjs';
import { LIMIT } from './pr-size.mjs';

export const ROLES = {
  spec: { label: 'needs-spec', takesComments: true },
  implement: { label: 'ready', takesComments: false },
};

export const SIZE_APPROVAL_LABEL = 'size-approved';

const PAGE_SIZE = 100;
const MAX_PAGES = 30;

const hasLabel = (issue, label) => (issue.labels ?? []).some(l => (l.name ?? l).toLowerCase() === label.toLowerCase());
const skip = reason => ({ run: false, reason });

/** Decides from the event alone whether it could start the role's run. Returns { run, reason }. */
export function decideTrigger({ role, eventName, event, ownerUserIds }) {
  const { label, takesComments } = ROLES[role] ?? {};
  if (!label) throw new Error(`Unknown role "${role}". Known roles: ${Object.keys(ROLES).join(', ')}.`);
  const issue = event.issue;
  if (!issue) return skip(`A ${eventName} event has no issue.`);
  if (issue.pull_request) return skip(`#${issue.number} is a pull request, not an issue.`);

  if (eventName === 'issues' && event.action === 'labeled') {
    if (event.label?.name?.toLowerCase() !== label) return skip(`The ${event.label?.name} label doesn't start the ${role} run.`);
    if (!ownerUserIds.includes(event.sender?.id)) return skip(`${event.sender?.login} applied ${label}, and only the owner can start a run.`);
    return { run: true, reason: `The owner applied ${label} to #${issue.number}.` };
  }
  if (eventName === 'issue_comment' && event.action === 'created' && takesComments) {
    if (!ownerUserIds.includes(event.comment?.user?.id)) return skip(`The comment is by ${event.comment?.user?.login}, not the owner.`);
    if (!hasLabel(issue, label)) return skip(`#${issue.number} doesn't have the ${label} label.`);
    return { run: true, reason: `The owner commented on #${issue.number}, which has ${label}.` };
  }
  return skip(`A ${eventName} ${event.action} event doesn't start the ${role} run.`);
}

/** Checks the issue as it is now. Returns a reason to skip, or null to run. */
export function issueProblem({ role, issue, ownerUserIds }) {
  if (!ownerUserIds.includes(issue.user?.id)) {
    return `#${issue.number} was opened by ${issue.user?.login}, who can edit its body. Only the owner's issues run.`;
  }
  if (issue.state !== 'open') return `#${issue.number} is ${issue.state}.`;
  if (!hasLabel(issue, ROLES[role].label)) return `#${issue.number} no longer has the ${ROLES[role].label} label.`;
  return null;
}

/** Parses the factory App slugs, comma-separated. Logins ending in [bot] are refused: slugs only. */
export function parseAppSlugs(text) {
  const slugs = String(text ?? '').split(/[\s,]+/).filter(Boolean);
  if (slugs.length === 0) throw new Error('FACTORY_APP_SLUGS is empty, so the factory\'s own comments can\'t be recognised.');
  const bad = slugs.find(slug => !/^[a-z0-9][a-z0-9-]*$/.test(slug));
  if (bad) throw new Error(`FACTORY_APP_SLUGS must hold App slugs such as berbevans-factory-spec, not "${bad}".`);
  return slugs;
}

/** The factory App slug that wrote the comment, or null for anyone else. */
const factoryAppSlug = (comment, appSlugs) =>
  comment.user?.type === 'Bot' ? appSlugs.find(slug => comment.user?.login === `${slug}[bot]`) ?? null : null;

/** True for a comment the agent may read: the owner's, or one of the factory Apps'. */
export const isTrusted = (comment, { ownerUserIds, appSlugs }) =>
  ownerUserIds.includes(comment.user?.id) || factoryAppSlug(comment, appSlugs) !== null;

/** The heading for a trusted comment: the owner, or the App's role, taken from the end of its slug. */
function author(comment, appSlugs) {
  const slug = factoryAppSlug(comment, appSlugs);
  return slug ? `The ${slug.split('-').at(-1)} App (${slug})` : 'The owner';
}

/** Whether an owner was the last to apply the size approval label to the issue. */
export async function sizeApproved({ issue, ownerUserIds, api }) {
  if (!hasLabel(issue, SIZE_APPROVAL_LABEL)) return false;
  const appliedBy = labelAppliedBy(await fetchIssueEvents(api), SIZE_APPROVAL_LABEL);
  return appliedBy !== null && ownerUserIds.includes(appliedBy.id);
}

/** The agent's input, as Markdown: the issue, the trusted comments oldest first, and any size approval. */
export function buildInput({ issue, comments, ownerUserIds, appSlugs, approved = false }) {
  const trusted = comments.filter(comment => isTrusted(comment, { ownerUserIds, appSlugs }));
  const left = comments.length - trusted.length;
  return [
    `# Issue #${issue.number}: ${issue.title}`,
    '',
    issue.body?.trim() || '(The issue has no description.)',
    '',
    '## Comments',
    '',
    ...(trusted.length === 0 ? ['(No comments.)', ''] : trusted.flatMap(comment => [
      `### ${author(comment, appSlugs)}, ${comment.created_at}`, '', comment.body.trim(), '',
    ])),
    ...(left > 0 ? [`(${left} comment${left === 1 ? '' : 's'} by other people left out.)`, ''] : []),
    ...(approved ? ['## Size approval', '', `The owner applied \`${SIZE_APPROVAL_LABEL}\`: this issue may be one PR of up to ${LIMIT} changed lines.`, ''] : []),
  ].join('\n');
}

export async function fetchComments({ apiUrl, repository, number, token, fetchImpl }) {
  const comments = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await getJson(
      `${apiUrl}/repos/${repository}/issues/${number}/comments?per_page=${PAGE_SIZE}&page=${page}`, token, fetchImpl);
    comments.push(...batch);
    if (batch.length < PAGE_SIZE) return comments;
  }
  throw new Error(`#${number} has more than ${PAGE_SIZE * MAX_PAGES} comments, so its input can't be built.`);
}

/** Decides, then builds the input file. Resolves to { passed, lines, outputs } for the action. */
export async function run({ role, inputFile, env, fetchImpl = fetch, readEvent = file => JSON.parse(fs.readFileSync(file, 'utf8')) }) {
  const ownerUserIds = parseUserIds(env.OWNER_USER_IDS, 'OWNER_USER_IDS');
  const appSlugs = parseAppSlugs(env.FACTORY_APP_SLUGS);
  const decision = decideTrigger({ role, eventName: env.GITHUB_EVENT_NAME, event: readEvent(env.GITHUB_EVENT_PATH), ownerUserIds });
  if (!decision.run) return { passed: true, lines: [`Not starting: ${decision.reason}`], outputs: { run: 'false' } };

  const number = readEvent(env.GITHUB_EVENT_PATH).issue.number;
  const api = { apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, number, token: env.GITHUB_TOKEN, fetchImpl };
  const issue = await getJson(`${api.apiUrl}/repos/${api.repository}/issues/${number}`, api.token, fetchImpl);
  const problem = issueProblem({ role, issue, ownerUserIds });
  if (problem) return { passed: true, lines: [`Not starting: ${problem}`], outputs: { run: 'false' } };

  const comments = await fetchComments(api);
  const approved = await sizeApproved({ issue, ownerUserIds, api });
  fs.mkdirSync(path.dirname(inputFile), { recursive: true });
  fs.writeFileSync(inputFile, buildInput({ issue, comments, ownerUserIds, appSlugs, approved }));
  const lines = [decision.reason, ...(approved ? [`The owner approved a size of up to ${LIMIT} lines.`] : [])];
  return { passed: true, lines, outputs: { run: 'true', issue: String(number), 'size-approved': String(approved) } };
}

await runIfMain(import.meta.url, async env => {
  const [role, inputFile] = process.argv.slice(2);
  if (!role || !inputFile) throw new Error('Usage: factory-trigger.mjs <role> <input file>');
  const result = await run({ role, inputFile, env });
  const outputs = Object.entries(result.outputs).map(([key, value]) => `${key}=${value}\n`).join('');
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, outputs);
  return result;
});
