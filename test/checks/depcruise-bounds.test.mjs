import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run as processRun } from '../../src/base/process.mjs';
import { check } from '../../src/checks/engines/depcruise.mjs';
import { boundedRun } from '../../src/kernel/run.mjs';
import { registryRepo, runCheck as runRegistryCheck } from '../support/registry-fixture.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { fakeRun } from '../support/engine-fakes.mjs';
import { cleanup } from '../support/model-fixture.mjs';

after(cleanupEngineTemps);
after(cleanup);

const G = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] });
const CONFIG = JSON.stringify({ forbidden: [{ name: 'no-vendor', severity: 'error', from: { path: '^src/' }, to: { path: '^(pg|ws|jose)$' } }] });
const PLACES = Math.max(1, availableParallelism());

/** @param {number} n @returns {{ repo: string, targets: import('../../src/checks/index.mjs').CheckTarget[] }} n trees that each import pg */
function trees(n) {
  const repo = writeTree(engineTemp(), { '.dependency-cruiser.json': CONFIG });
  const roots = Array.from({ length: n }, () => writeTree(engineTemp(), { 'src/a.ts': "import x from 'pg';\nexport const a = x;\n" }));
  return { repo, targets: roots.map((root) => ({ root, guardrails: [G], files: async () => ['src/a.ts'] })) };
}

/**
 * An unbounded stand-in runner: a cruise of tree i waits `delay(i)` ms, then answers with `answer(i)`
 * or the fake of engine-fakes.mjs.
 * @param {string[]} roots
 * @param {(i: number) => number} delay
 * @param {(i: number) => import('../../src/base/process.mjs').RunResult | null} [answer]
 */
function standIn(roots, delay, answer = () => null) {
  const seen = { running: 0, most: 0, started: /** @type {number[]} */ ([]), wrappers: /** @type {string[]} */ ([]) };
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => {
    if (argv[0] !== 'fake-depcruise' || argv.includes('--version')) return fakeRun(argv, opts);
    const i = roots.indexOf(opts.cwd);
    seen.started.push(i);
    seen.wrappers.push(argv[argv.indexOf('--config') + 1]);
    seen.running++;
    seen.most = Math.max(seen.most, seen.running);
    try {
      await new Promise((resolve) => { setTimeout(resolve, delay(i)); });
      return answer(i) ?? (await fakeRun(argv, opts));
    } finally {
      seen.running--;
    }
  };
  return { run, seen };
}

/** @returns {Promise<void>} after two turns of the event loop, in which the listeners of a finished guard are given back */
const turns = () => new Promise((resolve) => { setImmediate(() => setImmediate(() => resolve(undefined))); });

test('the depcruise engine and the registry check give the signal listeners back after a normal return', async () => {
  await turns();
  const before = process.listenerCount('SIGINT');
  const { repo, targets } = trees(2);
  /** @type {number[]} */
  const during = [];
  const { run: inner } = standIn(targets.map((t) => t.root), () => 5);
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    if (argv[0] === 'fake-depcruise' && !argv.includes('--version')) during.push(process.listenerCount('SIGINT'));
    return inner(argv, opts);
  };
  await check.checkMany?.(engineContext({ root: repo, repoRoot: repo, guardrails: [G], run }), targets);
  assert.ok(during.length > 0 && during.every((n) => n > before), `depcruise holds a guard while it runs: ${during.join(', ')} after ${before}`);
  await turns();
  assert.equal(process.listenerCount('SIGINT'), before, 'depcruise');
  /** @type {number[]} */
  const generating = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const recordRun = (argv, opts) => {
    generating.push(process.listenerCount('SIGINT'));
    return processRun(argv, opts);
  };
  const reg = await runRegistryCheck(registryRepo(), { run: recordRun });
  assert.deepEqual(reg.lines, []);
  assert.ok(generating.length > 0 && generating.every((n) => n > before), `the registry check holds a guard while its generators run: ${generating.join(', ')} after ${before}`);
  await turns();
  assert.equal(process.listenerCount('SIGINT'), before, 'registries');
});

test('depcruise engine: with an unbounded runner at most as many cruises of one call run at once as the machine has processors, each with its own wrapper file', async () => {
  const { repo, targets } = trees(PLACES + 3);
  const { run, seen } = standIn(targets.map((t) => t.root), () => 30);
  const results = await check.checkMany?.(engineContext({ root: repo, repoRoot: repo, guardrails: [G], run }), targets);
  assert.equal(results?.length, PLACES + 3);
  assert.equal(seen.started.length, PLACES + 3);
  assert.equal(seen.most, PLACES);
  assert.equal(new Set(seen.wrappers).size, PLACES + 3, 'the targets have distinct wrapper files');
  assert.equal(new Set(seen.wrappers.map((w) => dirname(w))).size, 1, 'all wrapper files of one call lie in one directory');
  for (const w of seen.wrappers) assert.equal(existsSync(dirname(w)), false, w);
});

test('depcruise engine: no target starts after an earlier target failed, and the error is that of the first target', async () => {
  const { repo, targets } = trees(PLACES + 3);
  const { run, seen } = standIn(targets.map((t) => t.root), (i) => (i === 0 ? 5 : 80), (i) => (i === 0 ? { code: 3, signal: null, stdout: '', stderr: 'broken tree 0' } : null));
  await assert.rejects(check.checkMany?.(engineContext({ root: repo, repoRoot: repo, guardrails: [G], run }), targets) ?? Promise.resolve(), (e) => e instanceof ToolError && e.message === 'dependency-cruiser exited 3 without output');
  assert.deepEqual([...seen.started].sort((a, b) => a - b), Array.from({ length: PLACES }, (_, i) => i), 'only the targets that had started before the failure ran');
  assert.equal(seen.running, 0);
  for (const w of seen.wrappers) assert.equal(existsSync(dirname(w)), false, w);
});

test('depcruise engine: under a bounded runner a target that waits for a place does not start after an earlier target failed', async () => {
  const { repo, targets } = trees(6);
  const { run, seen } = standIn(targets.map((t) => t.root), (i) => (i === 0 ? 5 : 80), (i) => (i === 0 ? { code: 3, signal: null, stdout: '', stderr: 'broken tree 0' } : null));
  await assert.rejects(check.checkMany?.(engineContext({ root: repo, repoRoot: repo, guardrails: [G], run: boundedRun(run, 2) }), targets) ?? Promise.resolve(), (e) => e instanceof ToolError && e.message === 'dependency-cruiser exited 3 without output');
  assert.deepEqual([...seen.started].sort((a, b) => a - b), Array.from({ length: Math.min(2, PLACES) }, (_, i) => i), 'only the targets that had a place before the failure ran');
  assert.equal(seen.running, 0);
});
