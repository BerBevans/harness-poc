// Reads a reusable workflow's text for the tests of who holds what.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const unique = (text, pattern) => [...new Set([...text.matchAll(pattern)].map(m => m[1]))].sort();
export const env = (text, name) => text.match(new RegExp(`^          ${name}: (.+)$`, 'm'))?.[1];
export const condition = text => text.match(/^ +if: (?:>-\n +)?(.+?(?:&&\n.+)*)$/m)?.[1].replace(/\s+/g, ' ');

/** Evaluates an expression made of names, strings, ==, !=, && and ||, with a missing value as ''. */
export const evaluate = (text, values) =>
  Function(`return ${text.replace('always()', 'true').replace(/\b(?:needs|github|inputs|steps)\.[\w.-]+/g, name => JSON.stringify(values[name] ?? ''))}`)();

/** The workflow with its comments left out, and each job's text by its id, with steps shared through anchors written in. */
export function readWorkflow(name) {
  const code = fs.readFileSync(path.join(ROOT, '.github/workflows', name), 'utf8').split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  const shared = Object.fromEntries([...code.matchAll(/^      - &(\w+)\n([\s\S]*?)(?=\n      - |\n\n)/gm)].map(m => [m[1], m[2]]));
  const jobs = Object.fromEntries(code.slice(code.indexOf('\njobs:\n') + 7).split(/^(?=  [a-z-]+:$)/m)
    .map(text => [text.match(/^  ([a-z-]+):/)[1], text.replace(/^      - \*(\w+)$/gm, (_, anchor) => `      - ${shared[anchor].trim()}`)]));
  const steps = job => jobs[job].split(/\n      - /).slice(1);
  const step = (job, title) => {
    const found = steps(job).find(text => text.includes(`name: ${title}\n`));
    assert.ok(found, `no step "${title}" in ${job}`);
    return found;
  };
  const keys = () => Object.fromEntries(Object.entries(jobs).map(([job, text]) => [job, unique(text, /secrets\.([\w-]+)/g)]));
  const granted = () => Object.fromEntries(Object.entries(jobs).map(([job, text]) => [job, (/^    permissions: \{\}$/m.test(text) ? '' : text.match(/^    permissions:\n((?: {6}.+\n)+)/m)[1]).trim().split(/\n\s+/).map(line => line.replace(/ #.*/, '')).filter(Boolean)]));
  return { code, jobs, steps, step, keys, granted };
}
