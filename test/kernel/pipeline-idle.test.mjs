import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import { PATTERN_TIMEOUTS } from '../../src/checks/engines/pattern.mjs';
import { run as processRun } from '../../src/base/process.mjs';
import { RUN_ENDED, boundedRun } from '../../src/kernel/run.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { ENGINE_ID, REGISTRY, cleanup, itemsRegistry, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { archRepo, builtin, missingAny, spawnError, toolRun } from '../support/repo-fixture.mjs';

after(cleanup);

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * An inner runner that counts its starts; the program named `long` runs 60 ms, every other 5 ms.
 */
function countingInner() {
  /** @type {string[]} */
  const started = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv) => {
    started.push(String(argv[0]));
    await sleep(argv[0] === 'long' ? 60 : 5);
    return { code: 0, signal: null, stdout: '', stderr: '' };
  };
  return { run, started };
}

/** @param {import('../../src/base/process.mjs').RunResult} r */
function isEnded(r) {
  return r.code === null && r.signal === null && r.stdout === '' && r.stderr === RUN_ENDED && r.timedOut === undefined;
}

test('idle resolves when the programs in flight have ended; a caller that starts in the next turn after close gets no program', async () => {
  for (const chain of [1, 2]) {
    const inner = countingInner();
    const run = boundedRun(inner.run, 1);
    const first = run(['first'], { cwd: '.' });
    const ending = first.then(() => { run.close(); });
    /** @type {Promise<unknown>} */
    let next = first;
    for (let i = 1; i < chain; i++) next = next.then(() => undefined);
    const late = next.then(() => run(['later'], { cwd: '.' }));
    await ending;
    await run.idle();
    assert.equal(/** @type {any} */ (await first).code, 0);
    assert.ok(isEnded(/** @type {any} */ (await late)), `a start after ${chain} turn(s)`);
    assert.deepEqual(inner.started, ['first']);
  }
});

test('after close no program starts: a caller a full setImmediate turn later and one after a timer of 50 ms get the result of an ended run, and idle resolves', async () => {
  const inner = countingInner();
  const run = boundedRun(inner.run, 2);
  /** @type {Promise<import('../../src/base/process.mjs').RunResult>[]} */
  const lates = [];
  const first = run(['first'], { cwd: '.' }).then((r) => {
    lates.push(new Promise((resolve) => { setImmediate(() => { resolve(run(['immediate'], { cwd: '.' })); }); }));
    lates.push(new Promise((resolve) => { setTimeout(() => { resolve(run(['timer'], { cwd: '.' })); }, 50); }));
    return r;
  });
  assert.equal((await first).code, 0);
  run.close();
  await run.idle();
  const results = await Promise.all(lates);
  assert.equal(results.length, 2);
  for (const r of results) assert.ok(isEnded(r), JSON.stringify(r));
  await run.idle();
  assert.deepEqual(inner.started, ['first']);
});

test('a call that waits for a place when close comes does not start; the program in flight ends', async () => {
  const inner = countingInner();
  const run = boundedRun(inner.run, 1);
  const running = run(['long'], { cwd: '.' });
  const waiting = run(['waiting'], { cwd: '.' });
  await sleep(10);
  run.close();
  assert.ok(isEnded(await waiting));
  await run.idle();
  assert.equal((await running).code, 0);
  assert.deepEqual(inner.started, ['long']);
  assert.ok(isEnded(await run(['after'], { cwd: '.' })));
  assert.deepEqual(inner.started, ['long']);
});

test('while the pipeline ends, a branch of a failed check that tries its next program does not start it', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo();
  const real = toolRun([]);
  /** @type {string[][]} */
  const uv = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => {
    const tool = basename(/** @type {string} */ (argv[0]));
    if (tool === 'pnpm') throw spawnError();
    if (tool === 'uv') {
      uv.push([...argv]);
      await sleep(300);
      throw spawnError();
    }
    return real(argv, opts);
  };
  const r = await pipeline(repo.root, { run });
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(r.stdout.some((l) => l.startsWith('[S2-TOOL] cannot run pnpm')), shown(r));
  await sleep(100);
  assert.deepEqual(uv.map((a) => a[0]), ['uv'], 'the second candidate of uv started after the run had ended');
});

test('notices of two checks give equal standard error with concurrency 1 and 16 and in either order of arrival', async (t) => {
  const saved = PATTERN_TIMEOUTS.perFileMs;
  PATTERN_TIMEOUTS.perFileMs = 300;
  t.after(() => { PATTERN_TIMEOUTS.perFileMs = saved; });
  const repo = pipelineRepo({
    guardrails: [{ ...engineGuardrail(), check: { engine: 'pattern', options: { pattern: '(?:a|aa)*c' } } }, builtin(REGISTRY)],
    registries: [itemsRegistry('reg-items', { generator: { argv: ['node', 'gen/fail.mjs', '{out}'] } })],
    files: {
      'gen/fail.mjs': "console.error('first line of the failure');\nconsole.error('second line of the failure');\nprocess.exit(3);\n",
      [`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`]: 'aac\n',
      'src/slow.ts': `${'a'.repeat(48)}!\n`,
    },
  });
  /** @type {string[] | null} */
  let stderr = null;
  /** @type {Set<string>} */
  const arrivals = new Set();
  for (const concurrency of [1, 16]) {
    for (const delay of [0, 1500]) {
      /** @type {import('../../src/base/process.mjs').Run} */
      const run = async (argv, opts) => {
        if (argv[1] === 'gen/fail.mjs') await sleep(delay);
        return processRun(argv, opts);
      };
      /** @type {string[]} */
      const order = [];
      const r = await pipeline(repo.root, { run, concurrency, notice: (line) => { order.push(line.startsWith('[S2-PATTERN-TIMEOUT]') ? 'pattern' : 'registries'); } });
      assert.equal(r.exitCode, 2, shown(r));
      assert.ok(order.includes('pattern') && order.includes('registries'), order.join(' '));
      arrivals.add(order.join(' '));
      if (stderr === null) stderr = r.stderr;
      else assert.deepEqual(r.stderr, stderr, `concurrency ${concurrency}, delay ${delay}`);
    }
  }
  assert.ok(arrivals.size >= 2, `the notices arrived in one order only: ${[...arrivals].join(' | ')}`);
});
