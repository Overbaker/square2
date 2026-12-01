import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { run as processRun } from '../../src/base/process.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { programSpec } from '../support/pipeline-programs.mjs';
import { cleanup, itemsRegistry, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { REGISTRY } from '../support/registry-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';

after(cleanup);

/** @typedef {import('../../src/base/process.mjs').Run} Run */
/** @typedef {import('../../src/base/process.mjs').RunResult} RunResult */

/**
 * A repository with `n` small registries and no other guardrail than ARCH-REGISTRY; `edit` sets
 * their prepare commands and their order.
 * @param {number} n
 * @param {(regs: Array<Record<string, any>>) => void} edit
 * @param {'enforce' | 'observe'} [state]
 */
function repoWith(n, edit, state = 'enforce') {
  const spec = programSpec(0, n);
  edit(spec.registries);
  return pipelineRepo({ guardrails: [{ ...builtin(REGISTRY), state }], registries: spec.registries, files: spec.files });
}

/**
 * A runner that answers the prepare commands `node prep.mjs <name>` with `answers[name]` (default:
 * exit 0) and the generators named in `answers` by their path; every other program runs for real.
 * @param {Record<string, RunResult>} [answers]
 */
function standIn(answers = {}) {
  /** @type {string[]} */
  const prepares = [];
  /** @type {Run} */
  const run = async (argv, opts) => {
    if (argv[1] === 'prep.mjs') {
      prepares.push(String(argv[2]));
      return answers[String(argv[2])] ?? { code: 0, signal: null, stdout: '', stderr: '' };
    }
    const own = answers[String(argv[1])];
    return own ?? processRun(argv, opts);
  };
  return { run, prepares };
}

/** @param {string} stderr @returns {RunResult} */
const timedOut = (stderr) => ({ code: null, signal: 'SIGTERM', stdout: '', stderr, timedOut: true });
const failed = { code: 6, signal: null, stdout: '', stderr: '' };

/** @param {string} id @param {string} what @param {string} command */
const toolLine = (id, what, command) => `[S2-TOOL] registry ${id}: the ${what} was stopped at its time limit of 900 s: ${command} — Instead: make it finish within the limit, or raise generator.timeout_s of registry ${id} in .square2/architecture.json`;

/** @param {string} id @param {string} command @returns {string} the line of a prepare stopped by its time limit */
const stoppedLine = (id, command) => `[S2-TOOL] registry ${id}: the prepare command was stopped at its time limit of 900 s: ${command}; checks may read its output, so the run ends without a verdict — Instead: make it finish within the limit, or raise generator.timeout_s of registry ${id} in .square2/architecture.json`;

/** @param {string} id @param {string} command @returns {string} the line of a prepare that exited 6 */
const failedLine = (id, command) => `[S2-TOOL] registry ${id}: the prepare command failed (exited 6): ${command}; checks may read its output, so the run ends without a verdict — Instead: make the prepare command of registry ${id} exit 0 in the checkout, then run square2 check again`;

test('a failed prepare ends the phase and the run: no later prepare runs, exit 2 with its S2-TOOL line', async () => {
  const repo = repoWith(2, (regs) => {
    regs[0].prepare = ['node', 'prep.mjs', 'reg-0'];
    Object.assign(regs[1], { prepare: ['node', 'prep.mjs', 'reg-1'], after: ['reg-0'], inputs: 'checkout' });
  });
  const s = standIn({ 'reg-0': failed, 'reg-1': timedOut('') });
  const r = await pipeline(repo.root, { run: s.run });
  assert.deepEqual(s.prepares, ['reg-0']);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [failedLine('reg-0', 'node prep.mjs reg-0')]);
});

test('a prepare stopped by its time limit gives exit 2 with the S2-TOOL line and its notices, also with ARCH-REGISTRY in observe', async () => {
  const repo = repoWith(3, (regs) => {
    for (const r of regs) r.prepare = ['node', 'prep.mjs', r.id];
    Object.assign(regs[1], { after: ['reg-0'], inputs: 'checkout' });
  }, 'observe');
  const s = standIn({ 'reg-2': timedOut('still building\nalmost there\n') });
  const r = await pipeline(repo.root, { run: s.run });
  assert.deepEqual(s.prepares, ['reg-0', 'reg-1', 'reg-2']);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [stoppedLine('reg-2', 'node prep.mjs reg-2')]);
  const at = r.stderr.indexOf('registry reg-2: still building');
  assert.ok(at >= 0 && r.stderr[at + 1] === 'registry reg-2: almost there', shown(r));
  const silent = standIn({ 'reg-2': timedOut('') });
  const quiet = await pipeline(repo.root, { run: silent.run });
  assert.equal(quiet.exitCode, 2, shown(quiet));
  assert.ok(quiet.stderr.includes('registry reg-2: it printed nothing'), shown(quiet));
});

test('the prepare phase ends at the first prepare stopped by its time limit', async () => {
  const repo = repoWith(3, (regs) => { for (const r of regs) r.prepare = ['node', 'prep.mjs', r.id]; });
  const s = standIn({ 'reg-0': timedOut('slow'), 'reg-1': timedOut('slow') });
  const r = await pipeline(repo.root, { run: s.run });
  assert.deepEqual(s.prepares, ['reg-0']);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [stoppedLine('reg-0', 'node prep.mjs reg-0')]);
});

test('one prepare command that several registries name runs once', async () => {
  const repo = repoWith(3, (regs) => { for (const r of regs) r.prepare = ['node', 'prep.mjs', 'shared']; });
  const s = standIn();
  const r = await pipeline(repo.root, { run: s.run });
  assert.equal(r.exitCode, 0, shown(r));
  assert.deepEqual(s.prepares, ['shared']);
});

test('a generator stopped by its time limit gives the S2-TOOL line with the notices of what it printed', async () => {
  const repo = repoWith(1, () => {});
  const s = standIn({ 'gen/g0.mjs': timedOut('writing o0\n') });
  const r = await pipeline(repo.root, { run: s.run });
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [toolLine('reg-0', 'generator', 'node gen/g0.mjs {out}')]);
  assert.ok(r.stderr.includes('registry reg-0: writing o0'), shown(r));
});

/** Waits, then writes build/lib.mjs (an ignored path), as the build of a package would. */
const BUILD = `import { mkdirSync, writeFileSync } from 'node:fs';
await new Promise((resolve) => setTimeout(resolve, 200));
mkdirSync('build', { recursive: true });
writeFileSync('build/lib.mjs', "import { existsSync } from 'node:fs';\\nimport { join } from 'node:path';\\nexport const flagged = (root) => existsSync(join(root, 'flag.txt'));\\n");
`;

/** Imports the built module (it fails without it) and reports flag.txt of the tree it is given. */
const BUILT_CHECK = `const { flagged } = await import('../build/lib.mjs');
if (flagged(process.argv[2])) console.log(JSON.stringify({ path: 'flag.txt', subject: 'flag' }));
`;

test('a command guardrail whose script imports what a prepare command builds gives the same verdict on a fresh and on a warm checkout, its self-test included', { timeout: 120_000 }, async () => {
  const id = 'S2-BUILT-CHECK';
  const repo = pipelineRepo({
    guardrails: [{ ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/built-check.mjs', '{root}'] } } }, builtin(REGISTRY)],
    registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/build.mjs'] })],
    files: {
      '.gitignore': '/build/\n',
      'scripts/build.mjs': BUILD,
      'scripts/built-check.mjs': BUILT_CHECK,
      'flag.txt': 'x\n',
      [`.square2/fixtures/${id}/bad/flag.txt`]: 'x\n',
      [`.square2/fixtures/${id}/good/other.txt`]: 'x\n',
    },
  });
  const fresh = await pipeline(repo.root);
  const warm = await pipeline(repo.root);
  assert.equal(fresh.exitCode, 1, shown(fresh));
  assert.deepEqual(fresh.stdout, [`[${id}] flag.txt flag — Instead: ${engineGuardrail().instead}`]);
  assert.equal(warm.exitCode, fresh.exitCode);
  assert.deepEqual(warm.stdout, fresh.stdout);
});

test('three registries in the order of after whose first prepare fails: no later prepare runs, exit 2, one S2-TOOL line', async () => {
  const repo = repoWith(3, (regs) => {
    for (const r of regs) r.prepare = ['node', 'prep.mjs', r.id];
    Object.assign(regs[1], { after: ['reg-0'], inputs: 'checkout' });
    Object.assign(regs[2], { after: ['reg-1'], inputs: 'checkout' });
  });
  const s = standIn({ 'reg-0': failed });
  const r = await pipeline(repo.root, { run: s.run });
  assert.deepEqual(s.prepares, ['reg-0']);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [failedLine('reg-0', 'node prep.mjs reg-0')]);
});

test('a registry without a prepare whose generator fails, and one after it whose prepare is stopped by its time limit: exit 2 with the S2-TOOL line of the second', async () => {
  const repo = repoWith(2, (regs) => {
    Object.assign(regs[1], { prepare: ['node', 'prep.mjs', 'reg-1'], after: ['reg-0'], inputs: 'checkout' });
  });
  const s = standIn({ 'gen/g0.mjs': failed, 'reg-1': timedOut('') });
  const r = await pipeline(repo.root, { run: s.run });
  assert.deepEqual(s.prepares, ['reg-1']);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [stoppedLine('reg-1', 'node prep.mjs reg-1')]);
  assert.ok(r.stderr.includes('registry reg-1: it printed nothing'), shown(r));
});

test('two registries that name the same failing prepare command: it runs once, and the line names the first registry in generation order', async () => {
  const repo = repoWith(2, (regs) => { for (const r of regs) r.prepare = ['node', 'prep.mjs', 'shared']; });
  const s = standIn({ shared: failed });
  const r = await pipeline(repo.root, { run: s.run });
  assert.deepEqual(s.prepares, ['shared']);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [failedLine('reg-0', 'node prep.mjs shared')]);
});
