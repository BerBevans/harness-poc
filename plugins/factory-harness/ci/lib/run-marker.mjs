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

/** True when the text holds anything that looks like a marker, however spaced or cased. */
export const holdsMarker = text => /<!--\s*factory-run/i.test(text);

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
