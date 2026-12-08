// The marker the implementer's post step ends every issue comment with, so a later workflow (the fix
// loop's trigger) can tell what the run was and how it ended without trusting what the agent wrote:
//
//   <!-- factory-run kind=implement outcome=done head=<40 hex> -->
//
// kind is implement (started by `ready`) or fix (started by a failing check), outcome is the plan's
// outcome or failed when the run didn't end validly, and head is the commit pushed, or none when
// nothing was pushed or the run didn't post normally (a push whose PR update then failed). Only the
// comment's last line counts, and the plan step refuses an agent comment that holds a marker, so the
// agent can't write one the post step didn't.

export const RUN_KINDS = ['implement', 'fix'];
export const MARKER_OUTCOMES = ['done', 'blocked', 'too-big', 'failed'];

const MARKER = new RegExp(
  `^<!-- factory-run kind=(${RUN_KINDS.join('|')}) outcome=(${MARKER_OUTCOMES.join('|')}) head=([0-9a-f]{40}|none) -->$`);

/**
 * True when the text holds anything that looks like a run or notice marker, however spaced or cased.
 * The agent could otherwise end its comment with a notice marker and silence the fix loop's notice.
 */
export const holdsMarker = text => /<!--\s*factory-/i.test(text);

/** The marker line for a run. outcome null means the run didn't end validly; head null means nothing was pushed. */
export function runMarker({ kind, outcome, head }) {
  if (!RUN_KINDS.includes(kind)) throw new Error(`The run kind must be one of ${RUN_KINDS.join(', ')}, not "${kind}".`);
  const marker = `<!-- factory-run kind=${kind} outcome=${outcome ?? 'failed'} head=${head ?? 'none'} -->`;
  if (!MARKER.test(marker)) throw new Error(`"${marker}" isn't a valid run marker.`);
  return marker;
}

/** A comment body with the marker as its last line. */
export const withMarker = (body, run) => `${body}\n\n${runMarker(run)}`;

/** The marker on a comment's last line, as { kind, outcome, head } (head null for none), or null. */
export function readRunMarker(body) {
  const match = String(body ?? '').trimEnd().split('\n').at(-1).match(MARKER);
  if (!match) return null;
  const [, kind, outcome, head] = match;
  return { kind, outcome, head: head === 'none' ? null : head };
}

// The fix loop's notice, posted when it stops on a done push and the owner must take over: the cap
// is reached (cap), or Build failed in a job the loop doesn't take (other-job). Its marker names the
// head, so each head gets one notice. It isn't a run marker, so the trigger's reading of the
// implementer's latest run is unchanged.
export const NOTICE_KINDS = ['cap', 'other-job'];
const NOTICE = /^<!-- factory-fix-notice head=([0-9a-f]{40}) -->$/;

/** The notice marker line for a head. */
export function noticeMarker(head) {
  const marker = `<!-- factory-fix-notice head=${head} -->`;
  if (!NOTICE.test(marker)) throw new Error(`"${head}" isn't a commit SHA.`);
  return marker;
}

/** The head a comment's notice marker names, from its last line, or null. */
export function readNoticeHead(body) {
  return String(body ?? '').trimEnd().split('\n').at(-1).match(NOTICE)?.[1] ?? null;
}
