// Posts the fix loop's notice on the issue with the implementer App's token, when the trigger stopped
// on what would otherwise have been its turn and the owner must take over: the cap is reached, or Build
// failed in a job the loop doesn't take. The text is fixed; nothing from the PR, the agent or the
// failed jobs goes into it. It ends with a notice marker naming the head, which the trigger reads so
// that each head gets one notice; a failed post leaves none, and the next Build run of that head tries
// again.
//
// Usage: node fix-notice.mjs
// Environment: FIX_ISSUE, FIX_HEAD, FIX_NOTICE (cap or other-job), BUILD_RUN_ID, BUILD_RUN_ATTEMPT,
// GITHUB_SERVER_URL, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_TOKEN (the implementer App's, issues
// write).

import { githubClient } from './implement-post.mjs';
import { MAX_FIX_RUNS } from './fix-trigger.mjs';
import { NOTICE_KINDS, noticeMarker } from './lib/run-marker.mjs';
import { runIfMain } from './lib/pull-request.mjs';

const SHA = /^[0-9a-f]{40}$/;

/** The notice's text, marker included. Throws on any value that isn't plainly what it should be. */
export function noticeBody({ notice, head, buildUrl }) {
  if (!NOTICE_KINDS.includes(notice)) throw new Error(`FIX_NOTICE must be one of ${NOTICE_KINDS.join(', ')}, not "${notice}".`);
  if (!SHA.test(head ?? '')) throw new Error(`FIX_HEAD must be a commit SHA, not "${head}".`);
  const what = notice === 'cap'
    ? `Build still fails at ${head}, and the fix loop has used its ${MAX_FIX_RUNS} attempts since \`ready\` was last applied.`
    : `Build failed at ${head} in a job the fix loop doesn't take, such as the image build.`;
  return [
    `**Over to you.** ${what} [The failed Build](${buildUrl}).`,
    '',
    'Re-applying `ready` starts an implementer run and resets the fix loop\'s count.',
    '',
    noticeMarker(head),
  ].join('\n');
}

/** Posts the notice. Resolves to { passed, lines }. */
export async function run({ env, fetchImpl = fetch }) {
  if (!/^\d+$/.test(env.FIX_ISSUE ?? '')) throw new Error(`FIX_ISSUE must be an issue number, not "${env.FIX_ISSUE}".`);
  if (!/^\d+$/.test(env.BUILD_RUN_ID ?? '') || !/^[1-9]\d*$/.test(env.BUILD_RUN_ATTEMPT ?? '')) {
    throw new Error('BUILD_RUN_ID and BUILD_RUN_ATTEMPT must name the failed Build attempt.');
  }
  const buildUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.BUILD_RUN_ID}/attempts/${env.BUILD_RUN_ATTEMPT}`;
  const body = noticeBody({ notice: env.FIX_NOTICE, head: env.FIX_HEAD, buildUrl });
  const client = githubClient({ apiUrl: env.GITHUB_API_URL, repository: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN, fetchImpl });
  await client.comment(Number(env.FIX_ISSUE), body);
  return { passed: true, lines: [`Posted the ${env.FIX_NOTICE} notice on #${env.FIX_ISSUE} for ${env.FIX_HEAD}.`] };
}

await runIfMain(import.meta.url, env => run({ env }));
