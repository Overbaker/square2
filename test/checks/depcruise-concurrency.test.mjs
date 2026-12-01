import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { check } from '../../src/checks/engines/depcruise.mjs';
import { boundedRun } from '../../src/kernel/run.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { fakeRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const G = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] });
const CONFIG = JSON.stringify({ forbidden: [{ name: 'no-vendor', severity: 'error', from: { path: '^src/' }, to: { path: '^(pg|ws|jose)$' } }] });

/** The cruises of one call that run at once with an unbounded runner. */
const PLACES = Math.max(1, availableParallelism());

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * A repository with a JSON configuration and one tree for each import; an empty import is a clean tree.
 * @param {string[]} imports
 */
function trees(imports) {
  const repo = writeTree(engineTemp(), { '.dependency-cruiser.json': CONFIG });
  const roots = imports.map((name) => writeTree(engineTemp(), { 'src/a.ts': name === '' ? 'export const a = 1;\n' : `import x from '${name}';\nexport const a = x;\n` }));
  return { repo, targets: roots.map((root) => ({ root, guardrails: [G], files: async () => ['src/a.ts'] })) };
}

/**
 * A stand-in runner: each cruise waits `delay(index of its tree)` and then answers with `answer`
 * (or the fake of engine-fakes.mjs); it records how many cruises run at once, the wrapper
 * configurations and the order in which the cruises end.
 * @param {string[]} roots
 * @param {(i: number) => number} delay
 * @param {(i: number) => Promise<import('../../src/base/process.mjs').RunResult> | null} [answer]
 */
function standIn(roots, delay, answer = () => null) {
  const seen = { running: 0, most: 0, cruises: 0, ended: /** @type {number[]} */ ([]), wrappers: /** @type {string[]} */ ([]) };
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => {
    if (argv[0] !== 'fake-depcruise' || argv.includes('--version')) return fakeRun(argv, opts);
    const i = roots.indexOf(opts.cwd);
    seen.wrappers.push(argv[argv.indexOf('--config') + 1]);
    seen.cruises++;
    seen.running++;
    seen.most = Math.max(seen.most, seen.running);
    try {
      await sleep(delay(i));
      return (await answer(i)) ?? (await fakeRun(argv, opts));
    } finally {
      seen.running--;
      seen.ended.push(i);
    }
  };
  return { run, seen };
}

/** @param {string} repo @param {import('../../src/base/process.mjs').Run} run */
const contextOf = (repo, run) => engineContext({ root: repo, repoRoot: repo, guardrails: [G], run });

test('depcruise engine: the cruises of the targets of one call run at the same time, as many as the runner lets through', async () => {
  const { repo, targets } = trees(['pg', 'ws', '', 'jose']);
  const roots = targets.map((t) => t.root);
  const free = standIn(roots, () => 60);
  const results = await check.checkMany?.(contextOf(repo, boundedRun(free.run, 8)), targets);
  assert.equal(results?.length, 4);
  assert.equal(free.seen.cruises, 4);
  assert.equal(free.seen.most, Math.min(4, Math.max(1, availableParallelism())), 'all four cruises run at once when the runner and the processors have places for them');
  const one = standIn(roots, () => 20);
  const again = await check.checkMany?.(contextOf(repo, boundedRun(one.run, 1)), targets);
  assert.deepEqual(again, results);
  assert.equal(one.seen.cruises, 4);
  assert.equal(one.seen.most, 1, 'a runner with one place runs one cruise at a time');
});

test('depcruise engine: the results keep the order of the targets when the cruises end in another order', async () => {
  const imports = ['pg', 'ws', '', 'jose'].slice(0, Math.min(4, PLACES));
  const { repo, targets } = trees(imports);
  const roots = targets.map((t) => t.root);
  const { run, seen } = standIn(roots, (i) => 40 * (roots.length - i));
  const results = await check.checkMany?.(contextOf(repo, run), targets);
  assert.deepEqual(seen.ended, roots.map((_, i) => roots.length - 1 - i), 'the last target of the wave ends first');
  assert.deepEqual(results?.map((r) => r.findings.map((f) => f.subject)), [['pg'], ['ws'], [], ['jose']].slice(0, imports.length));
  assert.deepEqual(results?.map((r) => r.version), Array(imports.length).fill('fake-depcruise 0.0.0-fake'));
});

test('depcruise engine: when two targets fail, the error and the notices are those of the first target, whatever ends first', async () => {
  const { repo, targets } = trees(['pg', 'ws', '']);
  const roots = targets.map((t) => t.root);
  /** @param {number} i */
  const fail = async (i) => (i < 2 ? { code: 3 + i, signal: null, stdout: '', stderr: `broken tree ${i}` } : null);
  const { run, seen } = standIn(roots, (i) => (i === 0 ? 120 : 10), fail);
  const ctx = contextOf(repo, run);
  await assert.rejects(check.checkMany?.(ctx, targets) ?? Promise.resolve(), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && e.message === 'dependency-cruiser exited 3 without output');
  assert.equal(seen.ended.at(-1), 0, 'the first target ends last');
  assert.equal(seen.cruises, Math.min(3, PLACES), 'the first wave started; on one processor only target 0 runs, and no target starts after it failed');
  if (PLACES >= 2) assert.equal(seen.ended[0], 1, 'with two places target 1 fails first, and the error is still that of target 0');
  assert.ok(ctx.notices.some((l) => l.includes('broken tree 0')), ctx.notices.join('\n'));
  assert.ok(!ctx.notices.some((l) => l.includes('broken tree 1')), ctx.notices.join('\n'));
});

test('depcruise engine: every wrapper directory is removed after success, after a failure and after a stopped cruise', async () => {
  const { repo, targets } = trees(['pg', 'ws', '']);
  const roots = targets.map((t) => t.root);
  const ok = standIn(roots, () => 10);
  await check.checkMany?.(contextOf(repo, ok.run), targets);
  assert.equal(ok.seen.wrappers.length, 3);
  for (const w of ok.seen.wrappers) assert.equal(existsSync(dirname(w)), false, w);
  /** @param {number} i */
  const stopped = async (i) => (i === 1 ? { code: null, signal: /** @type {NodeJS.Signals} */ ('SIGTERM'), stdout: '', stderr: '' } : null);
  const bad = standIn(roots, (i) => (i === 1 ? 5 : 150), stopped);
  await assert.rejects(check.checkMany?.(contextOf(repo, bad.run), targets) ?? Promise.resolve(), (e) => e instanceof ToolError && /was stopped by SIGTERM/.test(e.message));
  assert.equal(bad.seen.wrappers.length, Math.min(3, Math.max(2, PLACES)), 'target 2 starts only when it is in the first wave');
  assert.equal(bad.seen.running, 0, 'no cruise runs when the call has failed');
  for (const w of bad.seen.wrappers) assert.equal(existsSync(dirname(w)), false, w);
});
