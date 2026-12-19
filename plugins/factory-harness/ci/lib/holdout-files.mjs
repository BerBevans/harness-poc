// Where the private holdout repo keeps an issue's holdouts, and how a test file says which version of
// the scenarios it was written from. The test agent writes the mark and the holdout run checks it, so
// tests for scenarios the owner has since changed never count.

import { createHash } from 'node:crypto';

export const scenariosPath = issue => `scenarios/issue-${issue}.md`;
export const testClass = issue => `Issue${issue}Tests`;
export const testPath = (project, issue) => `${project}/${testClass(issue)}.cs`;

/** Git's ID for a file's content, as the API and `git hash-object` give it. */
export const blobSha = content => {
  const bytes = Buffer.from(content);
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};

/** True when the owner approved having no holdouts for the issue: "None: <reason>", and no scenarios. */
export const hasNoHoldouts = scenarios => /^None: \S/m.test(scenarios) && !/^### /m.test(scenarios);

/** The test file's first line. */
export const versionMark = (issue, sha) => `// Written from ${scenariosPath(issue)} at ${sha}.`;
