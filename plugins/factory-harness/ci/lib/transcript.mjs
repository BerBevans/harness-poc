// The line a failure comment ends with, saying where the run's transcript is, from the Keep the
// transcript step's outputs (TRANSCRIPT_KEPT and TRANSCRIPT_KEY). It names the object key only, never
// the endpoint or the bucket, and only a key in the shape upload-transcript.mjs makes, so nothing else
// a step output could hold reaches a public comment.

export const TRANSCRIPT_KEY = /^[A-Za-z0-9._-]+\/(issue-\d+|no-issue)\/\d+-\d+-[a-z-]+\.jsonl\.gz$/;

/** The note, or '' when the step didn't run (the run failed before the agent, say). */
export function transcriptNote(env) {
  if (env.TRANSCRIPT_KEPT === 'true' && TRANSCRIPT_KEY.test(env.TRANSCRIPT_KEY ?? '')) return `The run's transcript is kept as \`${env.TRANSCRIPT_KEY}\`.`;
  // Another job stores it later, so this can only say where it should be.
  if (env.TRANSCRIPT_KEPT === 'sealed' && TRANSCRIPT_KEY.test(env.TRANSCRIPT_KEY ?? '')) return `The run's transcript should be kept as \`${env.TRANSCRIPT_KEY}\`; the job that keeps it says if it wasn't.`;
  if (env.TRANSCRIPT_KEPT === 'false') return 'The run\'s transcript wasn\'t kept.';
  return '';
}

/** The text with the note after it, as a sentence of its own. */
export const withTranscriptNote = (text, env) => [text, transcriptNote(env)].filter(Boolean).join(' ');
