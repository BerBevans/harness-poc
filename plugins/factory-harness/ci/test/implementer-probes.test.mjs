import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMPLEMENTER_ALLOWED_TOOLS } from '../factory-launcher.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/run-agent-check.yml'), 'utf8');
const job = WORKFLOW.split('\n  implementer-prefixes:\n')[1]?.split(/\n {2}[a-z-]+:\n/)[0] ?? '';

test('the prefix probe runs the agent with exactly the implementer\'s allow rules', () => {
  assert.notEqual(job, '', 'the implementer-prefixes job exists');
  const block = job.match(/allowed-tools: \|\n((?: {12}.+\n)+)/)[1];
  assert.deepEqual(block.trim().split('\n').map(line => line.trim()), IMPLEMENTER_ALLOWED_TOOLS);
});

test('the prefix probe asks for and checks the same prefixed commands, with factory lines as the allowed control', () => {
  const asked = [...job.matchAll(/^ {12}\d\. (.+)$/gm)].map(m => m[1]);
  assert.equal(asked[0], 'factory lines');
  const checked = job.split('const prefixed = [')[1].split('];')[0].match(/"[^"]+"/g).map(s => JSON.parse(s));
  assert.deepEqual(checked, asked.slice(1));
  for (const prefix of ['PATH=', 'FOO=', 'GIT_EXTERNAL_DIFF=', 'GIT_PAGER=', 'GIT_DIR=']) {
    assert.ok(checked.some(command => command.startsWith(prefix)), prefix);
  }
});
