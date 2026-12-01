import { run as processRun } from '../../src/base/process.mjs';
import { LAYOUT, engineGuardrail } from './model-fixture.mjs';
import { REGISTRY } from './registry-fixture.mjs';
import { builtin } from './repo-fixture.mjs';

/** A command that waits a little and reports flag.txt of the tree it is given. */
export const FLAG_SCRIPT = `import { existsSync } from 'node:fs';
import { join } from 'node:path';
const root = process.argv[2];
await new Promise((resolve) => setTimeout(resolve, 20));
if (existsSync(join(root, 'flag.txt'))) console.log(JSON.stringify({ path: 'flag.txt', subject: 'flag' }));
`;

/**
 * @param {number} i
 * @returns {string} a generator that writes o<i>/x.txt below its output directory
 */
export function smallGenerator(i) {
  return `import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const out = process.argv[2];
await new Promise((resolve) => setTimeout(resolve, 20));
mkdirSync(join(out, 'o${i}'), { recursive: true });
writeFileSync(join(out, 'o${i}', 'x.txt'), '${i}\\n');
`;
}

/**
 * A model spec part with `commands` command guardrails (with fixtures) and ARCH-REGISTRY with
 * `registries` small registries (with tracked outputs that equal a fresh generation).
 * @param {number} commands
 * @param {number} registries
 */
export function programSpec(commands, registries) {
  /** @type {Record<string, string>} */
  const files = { 'scripts/flag.mjs': FLAG_SCRIPT };
  const guardrails = [];
  for (let c = 0; c < commands; c++) {
    const id = `S2-FLAG-${String.fromCharCode(65 + c)}`;
    guardrails.push({ ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/flag.mjs', '{root}'] } } });
    files[`.square2/fixtures/${id}/bad/flag.txt`] = 'x\n';
    files[`.square2/fixtures/${id}/good/other.txt`] = 'x\n';
  }
  const regs = [];
  for (let i = 0; i < registries; i++) {
    regs.push({ id: `reg-${i}`, sources: [`gen/g${i}.mjs`], generator: { argv: ['node', `gen/g${i}.mjs`, '{out}'] }, outputs: [`o${i}/*.txt`], why: `registry ${i}`, decided_by: LAYOUT });
    files[`gen/g${i}.mjs`] = smallGenerator(i);
    files[`o${i}/x.txt`] = `${i}\n`;
  }
  if (registries > 0) guardrails.push(builtin(REGISTRY));
  return { guardrails, registries: regs, files };
}

/**
 * The real runner, counting the programs that run at once.
 * @returns {{ run: import('../../src/base/process.mjs').Run, peak: () => number, starts: string[][] }}
 */
export function countingRun() {
  let active = 0;
  let peak = 0;
  /** @type {string[][]} */
  const starts = [];
  return {
    starts,
    peak: () => peak,
    run: async (argv, opts) => {
      active++;
      peak = Math.max(peak, active);
      starts.push([...argv]);
      try {
        return await processRun(argv, opts);
      } finally {
        active--;
      }
    },
  };
}
