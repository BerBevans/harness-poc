import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { testProblem } from '../holdout-tests.mjs';

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const steps = fs.readFileSync(path.join(ROOT, 'actions/holdout-tests/action.yml'), 'utf8').split(/\n {4}- /).slice(1);

test('the agent can write only its test file, build only the test project, and has no GitHub token', () => {
  const agent = steps.find(step => step.startsWith('name: Run the holdout tester'));
  assert.doesNotMatch(agent, /github\.token|GITHUB_TOKEN|GH_TOKEN/);
  assert.match(agent, /AGENT_ALLOWED_TOOLS: \|\n {10}Read\(\.\/\*\*\)\n {10}Edit\(\.\/\$\{\{ steps\.prepare\.outputs\.file \}\}\)\n {10}Bash\(factory build \$\{\{ inputs\.test-project \}\}\*\)\n {8}\w/);
  for (const step of steps.slice(0, 2)) assert.match(step, /persist-credentials: false/);
  assert.deepEqual(steps.filter(step => step.includes('inputs.claude-code-oauth-token')).map(step => step.match(/name: (.+)/)[1]),
    ['Run the holdout tester', 'Check the tests and open their PR']);
});

test('what the prompt asks for is what the script accepts', () => {
  const prompt = fs.readFileSync(path.join(ROOT, 'plugins/factory-harness/prompts/holdout-tester.md'), 'utf8');
  const trait = prompt.match(/`(\[Trait\(.+?\)\])`/)[1];
  const [whole, part] = [...prompt.matchAll(/`(\/\/ Not tested: .+?)`/g)].map(([, line]) => line);
  const text = `namespace P;\n\npublic class Issue5Tests\n{\n    ${trait}\n    ${part}\n    ${whole.replace('scenario 3', 'scenario 4')}\n}\n`;
  assert.equal(testProblem(text, { issue: 5, scenarios: '### 3. One\n\n### 4. Two\n' }), null);
});
