import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { boundedRun } from '../../src/kernel/run.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { countingRun, programSpec } from '../support/pipeline-programs.mjs';
import { cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';

after(cleanup);

test('at most `concurrency` programs run at once over all checks, the generators of the registries check included', async () => {
  const spec = programSpec(3, 3);
  const repo = pipelineRepo({ guardrails: spec.guardrails, registries: spec.registries, files: spec.files });
  for (const concurrency of [1, 2, 3]) {
    const counter = countingRun();
    const r = await pipeline(repo.root, { run: counter.run, concurrency });
    assert.equal(r.exitCode, 0, shown(r));
    const generators = counter.starts.filter((a) => /gen\/g\d\.mjs$/.test(a[1] ?? ''));
    const commands = counter.starts.filter((a) => a[1] === 'scripts/flag.mjs');
    assert.equal(generators.length, 3);
    assert.equal(commands.length, 3 * 2 + 3, 'two fixture trees and the tree for each command guardrail');
    assert.ok(counter.peak() <= concurrency, `peak ${counter.peak()} with concurrency ${concurrency}`);
    assert.equal(counter.peak(), concurrency, 'the bound is used');
  }
});

test('boundedRun: a waiting caller holds no place, and the order of the starts is the order of the calls', async () => {
  let active = 0;
  let peak = 0;
  /** @type {number[]} */
  const order = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const inner = async (argv) => {
    active++;
    peak = Math.max(peak, active);
    order.push(Number(argv[0]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    return { code: 0, signal: null, stdout: '', stderr: '' };
  };
  const run = boundedRun(inner, 3);
  await Promise.all(Array.from({ length: 12 }, (_, i) => run([String(i)], { cwd: '.' })));
  assert.equal(peak, 3);
  assert.deepEqual(order, Array.from({ length: 12 }, (_, i) => i));
  const failing = boundedRun(async () => { throw Object.assign(new Error('spawn x ENOENT'), { code: 'ENOENT' }); }, 1);
  await assert.rejects(failing(['x'], { cwd: '.' }), /ENOENT/);
  await assert.rejects(failing(['x'], { cwd: '.' }), /ENOENT/, 'a failed start gives its place back');
});
