import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ACCEPTABLE, IMPLEMENTER_STOP, LIMIT, SPEC_AIM, TARGET } from '../pr-size.mjs';

// The size numbers live in pr-size.mjs. The prompts are checked by implementer-prompt.test.mjs and
// spec-post.test.mjs; this checks the docs and the action, which state the same numbers in words,
// so moving a limit fails here until every statement of it has moved too.

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const read = file => fs.readFileSync(repoRoot + file, 'utf8');

const STATEMENTS = {
  'docs/decisions.md': [
    `If it won't fit in about ${SPEC_AIM} changed lines, it proposes a split`,
    `The ${LIMIT}-line limit leaves room above that aim.`,
    `above ${ACCEPTABLE} changed lines the implementer carries on and says so in the PR`,
    `At ${IMPLEMENTER_STOP} it stops`,
    `The ${LIMIT - IMPLEMENTER_STOP} lines below the ${LIMIT} limit`,
    `Specs still aim at ${SPEC_AIM}`,
    `Aim for ${TARGET} changed lines; ${ACCEPTABLE} is acceptable and ${LIMIT} is a hard limit.`,
    `\`too-big\`, at ${IMPLEMENTER_STOP} changed lines (above ${LIMIT} with \`size-approved\`)`,
    `${TARGET} target, ${LIMIT} hard limit`,
  ],
  'docs/hooks.md': [
    `fails a PR that changes more than ${LIMIT} lines, added plus removed, and warns above ${ACCEPTABLE}.`,
    `A \`complete\` outcome estimated above ${SPEC_AIM} changed lines is refused`,
  ],
  'actions/pr-size/action.yml': [
    `Fails a PR that changes more than ${LIMIT} lines`,
  ],
};

for (const [file, statements] of Object.entries(STATEMENTS)) {
  test(`${file} states the size numbers pr-size.mjs uses`, () => {
    const text = read(file).replace(/\s+/g, ' ');
    for (const statement of statements) {
      assert.ok(text.includes(statement), `${file} no longer says "${statement}": move its numbers with pr-size.mjs`);
    }
  });
}

test('the thresholds are in order', () => {
  assert.ok(TARGET < ACCEPTABLE && ACCEPTABLE < IMPLEMENTER_STOP && IMPLEMENTER_STOP < LIMIT);
  assert.ok(SPEC_AIM < IMPLEMENTER_STOP, 'a spec at its aim must leave the implementer room before it stops');
});
