import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { run as processRun } from '../../src/base/process.mjs';
import { runSelftest } from '../../src/kernel/run.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { programSpec } from '../support/pipeline-programs.mjs';
import { TODAY, cleanup, itemsRegistry, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { REGISTRY } from '../support/registry-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';

after(cleanup);

/** @typedef {import('../../src/base/process.mjs').Run} Run */

/**
 * Three small registries whose prepare commands are `node prep.mjs <id>`; reg-0 comes after reg-2,
 * so the order of the graph is reg-1, reg-2, reg-0. Two command guardrails; flag.txt in the tree
 * makes them fire.
 */
function prepareRepo() {
  const spec = programSpec(2, 3);
  const registries = spec.registries.map((r) => ({ ...r, prepare: ['node', 'prep.mjs', r.id], ...(r.id === 'reg-0' ? { after: ['reg-2'], inputs: 'checkout' } : {}) }));
  return pipelineRepo({ guardrails: spec.guardrails, registries, files: { ...spec.files, 'flag.txt': 'x\n' } });
}

/**
 * A runner that stands in for the prepare commands (they wait 30 ms and exit with the code that
 * `codes` gives, else 0) and runs every other program for real; it keeps the order of the events.
 * @param {Record<string, number>} [codes]
 */
function recordingRun(codes = {}) {
  /** @type {string[]} */
  const events = [];
  let preparing = 0;
  let overlap = 0;
  /** @type {Run} */
  const run = async (argv, opts) => {
    if (argv[1] === 'prep.mjs') {
      const id = String(argv[2]);
      preparing++;
      overlap = Math.max(overlap, preparing);
      events.push(`prepare-start ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 30));
      events.push(`prepare-end ${id}`);
      preparing--;
      return { code: codes[id] ?? 0, signal: null, stdout: '', stderr: '' };
    }
    events.push(`start ${argv.slice(1).join(' ')}`);
    return processRun(argv, opts);
  };
  return { run, events, overlap: () => overlap };
}

test('check runs the prepare commands first, one at a time in the order of the graph, and the generators do not start them again', async () => {
  const repo = prepareRepo();
  const rec = recordingRun();
  const r = await pipeline(repo.root, { run: rec.run });
  assert.equal(r.exitCode, 1, shown(r));
  const prepares = rec.events.filter((e) => e.startsWith('prepare-'));
  assert.deepEqual(prepares, ['prepare-start reg-1', 'prepare-end reg-1', 'prepare-start reg-2', 'prepare-end reg-2', 'prepare-start reg-0', 'prepare-end reg-0']);
  assert.equal(rec.overlap(), 1, 'never two prepare commands at once');
  const lastEnd = rec.events.lastIndexOf('prepare-end reg-0');
  const onTree = rec.events.map((e, i) => [e, i]).filter(([e]) => e === `start scripts/flag.mjs ${repo.root}` || /gen\/g\d\.mjs/.test(String(e)));
  assert.equal(onTree.filter(([e]) => /gen\/g\d\.mjs/.test(String(e))).length, 3, 'three generators');
  assert.equal(onTree.filter(([e]) => String(e).includes('scripts/flag.mjs')).length, 2, 'two command guardrails on the tree');
  for (const [e, i] of onTree) assert.ok(Number(i) > lastEnd, `${e} started before the last prepare command ended`);
  assert.equal(r.stdout.filter((l) => l.startsWith('[S2-FLAG-')).length, 2, shown(r));
});

test('check with --only that leaves out ARCH-REGISTRY, selftest and replay (prepare: plan): the prepare commands run when the model has ARCH-REGISTRY in observe or enforce', async () => {
  const repo = prepareRepo();
  const only = recordingRun();
  const r = await pipeline(repo.root, { run: only.run, only: ['S2-FLAG-*'] });
  assert.equal(r.exitCode, 1, shown(r));
  assert.deepEqual(only.events.filter((e) => e.startsWith('prepare-start')), ['prepare-start reg-1', 'prepare-start reg-2', 'prepare-start reg-0']);
  const self = recordingRun();
  const s = await runSelftest({ root: repo.root, today: TODAY, run: self.run, concurrency: 4 });
  assert.equal(s.exitCode, 0, [...s.stdout, ...s.stderr].join('\n'));
  assert.deepEqual(self.events.filter((e) => e.startsWith('prepare-start')), ['prepare-start reg-1', 'prepare-start reg-2', 'prepare-start reg-0']);
  const all = recordingRun();
  const planned = await pipeline(repo.root, { run: all.run, only: [REGISTRY] });
  assert.equal(planned.exitCode, 0, shown(planned));
  assert.equal(all.events.filter((e) => e.startsWith('prepare-start')).length, 3, 'with ARCH-REGISTRY planned they run');
  const replayLike = recordingRun();
  const other = await pipeline(repo.root, { run: replayLike.run, only: ['S2-FLAG-*'], prepare: 'plan' });
  assert.equal(other.exitCode, 1, shown(other));
  assert.deepEqual(replayLike.events.filter((e) => e.startsWith('prepare-')), [], 'with prepare: plan and ARCH-REGISTRY not planned none runs');
});

test('a failed prepare command ends the run: exit 2 with its S2-TOOL line, no later prepare, no other check', async () => {
  const repo = prepareRepo();
  const rec = recordingRun({ 'reg-1': 6 });
  const r = await pipeline(repo.root, { run: rec.run });
  assert.equal(r.exitCode, 2, shown(r));
  assert.equal(rec.events.filter((e) => e.startsWith('prepare-start')).length, 1, 'a failed prepare command ends the phase');
  assert.deepEqual(r.stdout, ['[S2-TOOL] registry reg-1: the prepare command failed (exited 6): node prep.mjs reg-1; checks may read its output, so the run ends without a verdict — Instead: make the prepare command of registry reg-1 exit 0 in the checkout, then run square2 check again'], shown(r));
  assert.equal(r.stdout.filter((l) => l.startsWith('[S2-FLAG-')).length, 0, shown(r));
  assert.equal(rec.events.filter((e) => /gen\/g1\.mjs/.test(e)).length, 0, 'the generator of the failed registry did not run');
  assert.equal(rec.events.filter((e) => /gen\/g[02]\.mjs/.test(e) || e.startsWith('start scripts/flag.mjs')).length, 0, 'no self-test and no check ran');
});

/** Waits, then copies src/input.txt to build/flag.txt (an ignored path), as a build of a package would. */
const BUILD = `import { mkdirSync, copyFileSync } from 'node:fs';
await new Promise((resolve) => setTimeout(resolve, 300));
mkdirSync('build', { recursive: true });
copyFileSync('src/input.txt', 'build/flag.txt');
`;

/** Reports build/flag.txt of the tree it is given when it holds the word violation. */
const BUILT_FLAG = `import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const file = join(process.argv[2], 'build', 'flag.txt');
if (existsSync(file) && readFileSync(file, 'utf8').includes('violation')) console.log(JSON.stringify({ path: 'src/input.txt', subject: 'built flag' }));
`;

test('a command guardrail that reads what a prepare command writes into an ignored path fires on a fresh checkout every time', { timeout: 120_000 }, async () => {
  const id = 'S2-BUILT-FLAG';
  for (let i = 0; i < 3; i++) {
    const repo = pipelineRepo({
      guardrails: [{ ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/built-flag.mjs', '{root}'] } } }, builtin(REGISTRY)],
      registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/build.mjs'] })],
      files: {
        '.gitignore': '/build/\n',
        'scripts/build.mjs': BUILD,
        'scripts/built-flag.mjs': BUILT_FLAG,
        'src/input.txt': 'violation\n',
        [`.square2/fixtures/${id}/bad/build/flag.txt`]: 'violation\n',
        [`.square2/fixtures/${id}/good/build/flag.txt`]: 'clean\n',
      },
    });
    const r = await pipeline(repo.root);
    assert.equal(r.exitCode, 1, `run ${i}: ${shown(r)}`);
    assert.ok(r.stdout.some((l) => l.startsWith(`[${id}] src/input.txt built flag`)), `run ${i}: ${shown(r)}`);
  }
});
