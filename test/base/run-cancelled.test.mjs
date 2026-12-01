import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cancelledResult, run } from '../../src/base/process.mjs';
import { boundedRun, RUN_ENDED } from '../../src/kernel/run.mjs';

/** @typedef {import('../../src/base/process.mjs').RunResult} RunResult */

const CANCELLED = { code: null, signal: null, stdout: '', stderr: '', cancelled: true };

test('run: a call whose cancelled holds starts no program and settles with the cancelled result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-cancelled-'));
  try {
    const file = join(dir, 'written');
    const r = await run([process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "")', file], { cwd: dir, cancelled: () => true });
    assert.deepEqual(r, CANCELLED);
    assert.deepEqual(cancelledResult(), CANCELLED);
    assert.equal(existsSync(file), false);
    const ran = await run([process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "")', file], { cwd: dir, cancelled: () => false });
    assert.equal(ran.code, 0);
    assert.equal(existsSync(file), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run: a cancelled predicate that throws gives a rejected promise, not a synchronous throw', async () => {
  /** @type {Promise<RunResult> | undefined} */
  let pending;
  assert.doesNotThrow(() => { pending = run([process.execPath, '-e', ''], { cwd: tmpdir(), cancelled: () => { throw new Error('predicate broke'); } }); });
  await assert.rejects(/** @type {Promise<RunResult>} */ (pending), /predicate broke/);
});

/** A stand-in program that counts how many run at once. */
function counting() {
  const seen = { running: 0, most: 0, started: /** @type {string[]} */ ([]) };
  /** @type {import('../../src/base/process.mjs').Run} */
  const inner = async (argv) => {
    seen.started.push(String(argv[0]));
    seen.running++;
    seen.most = Math.max(seen.most, seen.running);
    await new Promise((resolve) => { setTimeout(resolve, 10); });
    seen.running--;
    return { code: 0, signal: null, stdout: '', stderr: '' };
  };
  return { inner, seen };
}

test('boundedRun: a call cancelled after its turn gives its place back once, and idle asked during the turn resolves', async () => {
  const { inner, seen } = counting();
  const bounded = boundedRun(inner, 1);
  let asked = 0;
  const first = bounded(['cancelled'], { cwd: '.', cancelled: () => { asked++; return true; } });
  const idle = bounded.idle();
  const later = [bounded(['b'], { cwd: '.' }), bounded(['c'], { cwd: '.' }), bounded(['d'], { cwd: '.' })];
  assert.deepEqual(await first, CANCELLED);
  await Promise.all(later);
  await idle;
  assert.equal(asked, 1);
  assert.deepEqual(seen.started, ['b', 'c', 'd'], 'the cancelled call started no program');
  assert.equal(seen.most, 1, 'the place was given back once: never two programs at once with one place');
});

test('boundedRun: close during the turn before cancelled is asked starts no program and gives the place back', async () => {
  const { inner, seen } = counting();
  const bounded = boundedRun(inner, 1);
  let asked = 0;
  const first = bounded(['a'], { cwd: '.', cancelled: () => { asked++; return false; } });
  const waiting = bounded(['b'], { cwd: '.' });
  await new Promise((resolve) => { queueMicrotask(() => queueMicrotask(() => resolve(undefined))); });
  bounded.close();
  const r = await first;
  assert.equal(r.stderr, RUN_ENDED);
  assert.equal((await waiting).stderr, RUN_ENDED);
  await bounded.idle();
  assert.equal(asked, 0, 'the predicate is not asked after close');
  assert.deepEqual(seen.started, []);
});
