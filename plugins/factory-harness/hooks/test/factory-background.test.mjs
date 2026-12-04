import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bash, decisionTable, fakeContext, read } from './helpers.mjs';
import { evaluate } from '../guard.mjs';

// The container setting marks a factory run. FACTORY_ISSUE is left out of the table's context, so the shared
// helper's check of the local next step holds; the last test checks the denial with the issue set.
const factoryRun = fakeContext({ env: { FACTORY_DOTNET: 'container' } });
const inBackground = (command, value = true) => ({ ...bash(command), tool_input: { command, run_in_background: value } });

decisionTable({
  context: factoryRun,
  blocked: [
    ['a trailing &', bash('factory build &')],
    ['& with nothing after it but a space', bash('factory build & ')],
    ['& then a wait', bash('factory build & wait')],
    ['& then a read', bash('factory build & cat README.md')],
    ['& inside a subshell', bash('(factory build &)')],
    ['& inside a brace group', bash('{ factory build & }')],
    ['& inside a command substitution', bash('echo $(factory build &)')],
    ['& inside bash -c', bash(`bash -c 'factory build &'`)],
    ['a process substitution that the command can outlive', bash(': <(factory build)')],
    ['an output process substitution', bash('git log > >(cat)')],
    ['coproc', bash('coproc factory build')],
  ],
  allowed: [
    ['a build in the foreground', bash('factory build')],
    ['&&', bash('factory build && factory test')],
    ['2>&1', bash('factory build 2>&1')],
    ['&>', bash('factory build &> /dev/null')],
    ['>&', bash('factory build >& /dev/null')],
    ['|&', bash('factory build |& head')],
    ['& inside quotes', bash('git commit -m "Fix A & B"')],
    ['an escaped &', bash('echo a \\& b')],
    ['<( and & inside a here-document', bash('cat <<EOF\na & <(b)\nEOF')],
    ['a tool other than Bash', read('README.md')],
  ],
});

// The table's shared checks rebuild a Bash input from its command alone, so the background option is tested here.
test('in a factory run, the Bash tool\'s background option is blocked unless it is absent or false', () => {
  for (const value of [true, 'true', 1, null]) assert.match(evaluate(inBackground('factory build', value), factoryRun) ?? '', /the background option/, String(value));
  assert.equal(evaluate(inBackground('factory build', false), factoryRun), null);
});

test('outside a factory run, people keep background commands', () => {
  for (const input of [bash('npm run dev &'), inBackground('npm run dev'), bash('diff <(ls a) <(ls b)')]) {
    assert.equal(evaluate(input, fakeContext()), null, input.tool_input.command);
  }
});

test('the denial names what would keep running and says to wait for it', () => {
  const context = fakeContext({ env: { FACTORY_DOTNET: 'container', FACTORY_ISSUE: '35' } });
  assert.match(evaluate(bash('factory build &'), context), /in a factory run, "&" would leave a command running after the call returns, .*Run each command in the foreground and wait for it\. .*comment on issue #35/);
  assert.match(evaluate(inBackground('factory build'), context), /in a factory run, the background option would leave/);
});
