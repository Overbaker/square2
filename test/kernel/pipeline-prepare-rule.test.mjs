import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { run as processRun } from '../../src/base/process.mjs';
import { runSelftest } from '../../src/kernel/run.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { programSpec } from '../support/pipeline-programs.mjs';
import { REGISTRY, TODAY, cleanup, itemsRegistry, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';

after(cleanup);

/** @typedef {import('../../src/base/process.mjs').Run} Run */

/**
 * One command guardrail (S2-FLAG-A, flag.txt in the tree) and one registry whose prepare command
 * is `node prep.mjs`; ARCH-REGISTRY in `state`, or absent.
 * @param {string} state
 */
function repoIn(state) {
  const spec = programSpec(1, 1);
  spec.registries[0].prepare = ['node', 'prep.mjs'];
  const guardrails = state === 'absent' ? spec.guardrails.filter((g) => g.id !== REGISTRY) : spec.guardrails.map((g) => (g.id === REGISTRY ? { ...g, state } : g));
  return pipelineRepo({ guardrails, registries: spec.registries, files: { ...spec.files, 'flag.txt': 'x\n' } });
}

/**
 * A runner that answers `node prep.mjs` with `code` and records it, records the runs of the command
 * guardrail, and runs every other program for real.
 * @param {number} [code]
 */
function standIn(code = 0) {
  const seen = { prepares: 0, flags: 0 };
  /** @type {Run} */
  const run = async (argv, opts) => {
    if (argv[1] === 'prep.mjs') {
      seen.prepares++;
      return { code, signal: null, stdout: '', stderr: '' };
    }
    if (argv[1] === 'scripts/flag.mjs') seen.flags++;
    return processRun(argv, opts);
  };
  return { run, seen };
}

/** @param {string} root @param {Run} run @param {string[] | null} [only] */
const selftestOf = (root, run, only = null) => runSelftest({ root, today: TODAY, run, concurrency: 4, only });

test('check and selftest with --only that leaves out ARCH-REGISTRY run the prepare commands when the model has ARCH-REGISTRY in enforce or observe', async () => {
  for (const state of ['enforce', 'observe']) {
    const repo = repoIn(state);
    const c = standIn();
    const r = await pipeline(repo.root, { run: c.run, only: ['S2-FLAG-*'] });
    assert.equal(r.exitCode, 1, `${state}: ${shown(r)}`);
    assert.equal(c.seen.prepares, 1, `check, ${state}`);
    const s = standIn();
    const self = await selftestOf(repo.root, s.run, ['S2-FLAG-*']);
    assert.equal(self.exitCode, 0, `${state}: ${self.stdout.join('\n')}`);
    assert.equal(s.seen.prepares, 1, `selftest, ${state}`);
  }
});

test('with ARCH-REGISTRY absent, proposed, demoted or retired neither check nor selftest runs a prepare command', async () => {
  for (const state of ['absent', 'proposed', 'demoted', 'retired']) {
    const repo = repoIn(state);
    const c = standIn();
    const r = await pipeline(repo.root, { run: c.run });
    assert.equal(r.exitCode, 1, `${state}: ${shown(r)}`);
    assert.equal(c.seen.prepares, 0, `check, ${state}`);
    const s = standIn();
    const self = await selftestOf(repo.root, s.run);
    assert.equal(self.exitCode, 0, `${state}: ${self.stdout.join('\n')}`);
    assert.equal(s.seen.prepares, 0, `selftest, ${state}`);
  }
});

test('selftest: a failing prepare gives exit 2 with the S2-TOOL line that names selftest, and no self-test runs', async () => {
  const repo = repoIn('enforce');
  const s = standIn(3);
  const self = await selftestOf(repo.root, s.run, ['S2-FLAG-*']);
  assert.equal(self.exitCode, 2, self.stdout.join('\n'));
  assert.deepEqual(self.stdout, ['[S2-TOOL] registry reg-0: the prepare command failed (exited 3): node prep.mjs; checks may read its output, so the run ends without a verdict — Instead: make the prepare command of registry reg-0 exit 0 in the checkout, then run square2 selftest again']);
  assert.equal(s.seen.flags, 0, 'no self-test ran');
});

/** Writes build/lib.mjs, as the build of a package would. */
const BUILD_LIB = `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('build', { recursive: true });
writeFileSync('build/lib.mjs', "import { existsSync } from 'node:fs';\\nimport { join } from 'node:path';\\nexport const flagged = (root) => existsSync(join(root, 'flag.txt'));\\n");
`;

/** Imports the built module (it fails without it) and reports flag.txt of the tree it is given. */
const IMPORTS_BUILD = `const { flagged } = await import('../build/lib.mjs');
if (flagged(process.argv[2])) console.log(JSON.stringify({ path: 'flag.txt', subject: 'flag' }));
`;

test('check --only of a guardrail whose engine imports the build output gives the same result on a fresh and on a warm checkout', { timeout: 60_000 }, async () => {
  const id = 'S2-BUILT';
  const repo = pipelineRepo({
    guardrails: [{ ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/guard.mjs', '{root}'] } } }, builtin(REGISTRY)],
    registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/build.mjs'] })],
    files: {
      '.gitignore': '/build/\n',
      'scripts/build.mjs': BUILD_LIB,
      'scripts/guard.mjs': IMPORTS_BUILD,
      'flag.txt': 'x\n',
      [`.square2/fixtures/${id}/bad/flag.txt`]: 'x\n',
      [`.square2/fixtures/${id}/good/other.txt`]: 'x\n',
    },
  });
  const fresh = await pipeline(repo.root, { only: [id] });
  const warm = await pipeline(repo.root, { only: [id] });
  assert.equal(fresh.exitCode, 1, shown(fresh));
  assert.deepEqual(fresh.stdout, [`[${id}] flag.txt flag — Instead: ${engineGuardrail().instead}`]);
  assert.equal(warm.exitCode, fresh.exitCode);
  assert.deepEqual(warm.stdout, fresh.stdout);
});
