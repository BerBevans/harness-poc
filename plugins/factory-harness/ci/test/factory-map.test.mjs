import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PATCH_TARGET } from '../coverage.mjs';
import { MAX_FIX_RUNS } from '../fix-trigger.mjs';
import { MAX_SCENARIOS } from '../holdout-draft.mjs';
import { THRESHOLD } from '../mutation.mjs';
import { IMPLEMENTER_STOP, LIMIT, SPEC_AIM } from '../pr-size.mjs';

// docs/factory-map.html draws how work moves through the factory. The limits it shows sit in one LIMITS
// object, so moving a limit in the code fails here until the map has moved too. The rest of the map is
// updated by hand when a release changes it: see "Releasing" in CLAUDE.md.

const page = fs.readFileSync(new URL('../../../../docs/factory-map.html', import.meta.url), 'utf8');

test('the factory map uses the limits the code uses', () => {
  const source = page.match(/const LIMITS=(\{[^}]*\})/)?.[1];
  assert.ok(source, 'docs/factory-map.html no longer has a LIMITS object');
  const limits = JSON.parse(source.replace(/(\w+):/g, '"$1":'));
  // Agreed in docs/decisions.md ("for at most two rounds"), with no constant in the code.
  const { reviewRounds, ...enforced } = limits;
  assert.equal(reviewRounds, 2);
  assert.deepEqual(enforced, {
    specAim: SPEC_AIM,
    implementerStop: IMPLEMENTER_STOP,
    prLimit: LIMIT,
    changedLineCoverage: PATCH_TARGET.lines,
    mutationScore: THRESHOLD,
    maxScenarios: MAX_SCENARIOS,
    buildFixRuns: MAX_FIX_RUNS,
  });
});
