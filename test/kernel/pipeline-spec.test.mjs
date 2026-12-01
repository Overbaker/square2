import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { baselineText, shrink } from '../../src/kernel/classify.mjs';
import { archRepo, failingRun, missingAny, spawnError } from '../support/repo-fixture.mjs';
import { checkMini, copyMiniRepoV2, edit, put, shown } from '../support/pipeline-fixture.mjs';
import { ENGINE_ID, ENV_GENERATOR, cleanup, itemsRegistry, pipeline, pipelineRepo, writingGenerator } from '../support/pipeline-repo.mjs';
import { engineGuardrail, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const VIOLATION = "import x from 'vendor';\n";

/**
 * @param {string} state
 * @param {Record<string, any>} [fields]
 * @returns {Record<string, any>} the pattern guardrail of model-fixture in a state
 */
function vendor(state, fields = {}) {
  return { ...engineGuardrail(), state, ...fields };
}

test('Narrowed plan: only the guardrails whose id matches run, and the report says plan.mode only', async () => {
  const dir = copyMiniRepoV2();
  const r = await checkMini(dir, { only: ['S2-DEP-*'] });
  assert.equal(r.exitCode, 0, shown(r));
  const plan = /** @type {any} */ (r.report.plan);
  assert.deepEqual(plan, { mode: 'only', only: ['S2-DEP-*'], guardrails: ['S2-DEP-NO-VENDOR'] });
  assert.deepEqual(Object.keys(/** @type {object} */ (r.report.guardrails)), ['S2-DEP-NO-VENDOR']);
  assert.deepEqual(Object.keys(/** @type {object} */ (r.report.engine_versions)), ['depcruise']);
  const all = await checkMini(dir);
  assert.equal(/** @type {any} */ (all.report.plan).mode, 'all');
  for (const only of [['S2-NOPE-*'], ['S2-[DEP'], []]) {
    const bad = await checkMini(dir, { only });
    assert.equal(bad.exitCode, 2, JSON.stringify(only));
    assert.equal(bad.stdout.length, 1, shown(bad));
    assert.match(bad.stdout[0], /^\[S2-USAGE\] /);
  }
});

test('Unknown engine: a guardrail that names the engine mine is S2-MODEL naming the id and the engine', async () => {
  const dir = copyMiniRepoV2();
  edit(dir, '.square2/guardrails.json', (t) => t.replace('"engine": "ruff"', '"engine": "mine"'));
  const r = await checkMini(dir);
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(r.stdout.some((l) => l.startsWith('[S2-MODEL] ') && l.includes('S2-PY-BANNED-IMPORT') && l.includes('mine')), shown(r));
  assert.deepEqual(/** @type {any} */ (r.report).diagnostics, r.stdout);
  assert.equal(r.stderr.at(-1), `square2: cannot give a verdict (${r.stdout.length} problem(s))`);
});

test('Observe only: the finding of a guardrail in observe is advisory on standard error and the exit code is 0', async () => {
  const repo = pipelineRepo({ guardrails: [vendor('observe')], edit: (m) => { m.architecture = null; } });
  repo.put('src/v.ts', VIOLATION);
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 0, shown(r));
  assert.deepEqual(r.stdout, []);
  assert.ok(r.stderr.includes(`advisory [${ENGINE_ID}] src/v.ts:1 matches from 'vendor' — Instead: import the port in src/ports instead`), shown(r));
  assert.deepEqual(/** @type {any} */ (r.report.guardrails)[ENGINE_ID], { state: 'observe', hits: 1, new: 0, baselined: 0, excepted: 0, advisory: 1, unknown: false });
});

test('New finding: a finding of a guardrail in enforce that nothing covers is exit 1 on standard output', async () => {
  const repo = pipelineRepo({ guardrails: [vendor('enforce')], registries: [] });
  repo.put('src/v.ts', VIOLATION);
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 1, shown(r));
  assert.deepEqual(r.stdout, [`[${ENGINE_ID}] src/v.ts:1 matches from 'vendor' — Instead: import the port in src/ports instead`]);
  assert.equal(r.stderr.at(-1), 'square2: failed (1 new, 0 stale)');
});

test('Fixed violation, entry left: the stale entry is exit 1 with S2-BASELINE-STALE, and exit 0 after baseline shrink', async () => {
  const repo = pipelineRepo({ guardrails: [vendor('enforce')], registries: [] });
  repo.put('src/v.ts', VIOLATION);
  const first = await pipeline(repo.root);
  const f = /** @type {any[]} */ (first.report.findings)[0];
  repo.write('baseline', { schema_version: 2, entries: [{ fingerprint: f.fingerprint, guardrail: f.guardrail, path: f.path, subject: f.subject, count: 1 }] });
  assert.equal((await pipeline(repo.root)).exitCode, 0);
  repo.put('src/v.ts', 'export {};\n');
  const stale = await pipeline(repo.root);
  assert.equal(stale.exitCode, 1, shown(stale));
  assert.deepEqual(stale.stdout, [`[S2-BASELINE-STALE] src/v.ts the baseline lists 1 of ${ENGINE_ID} (from 'vendor'), the tree has 0 — Instead: run square2 baseline shrink`]);
  const model = /** @type {NonNullable<typeof stale.model>} */ (stale.model);
  repo.put('.square2/baseline.json', baselineText(shrink(model.evidence.baseline, /** @type {any} */ ({ stale: stale.report.stale }))));
  const shrunk = await pipeline(repo.root);
  assert.equal(shrunk.exitCode, 0, shown(shrunk));
});

test('Expired exception: the finding it covered is new and the exit code is 1; on its last day it still covers', async () => {
  const dir = copyMiniRepoV2();
  const expired = await checkMini(dir, { today: '2027-01-16' });
  assert.equal(expired.exitCode, 1, shown(expired));
  assert.deepEqual(expired.stdout, ['[S2-SUPPRESS-UNREGISTERED] apps/web/legacy/old.ts:1 has suppression eslint-disable — Instead: fix the cause, or register an exception in .square2/exceptions.json']);
  assert.deepEqual(/** @type {any} */ (expired.report).expired_exceptions, ['E-0001']);
  assert.ok(expired.stderr.includes('notice: exception E-0001 of S2-SUPPRESS-UNREGISTERED expired on 2027-01-15, so it covers nothing'), shown(expired));
  const onDay = await checkMini(dir, { today: '2027-01-15' });
  assert.equal(onDay.exitCode, 0, shown(onDay));
});

test('Baseline grew in the branch: check judges the finding against the baseline of the tree and exits 0', async () => {
  const repo = pipelineRepo({ guardrails: [vendor('enforce')], registries: [] });
  const base = repo.git(['rev-parse', 'HEAD']);
  repo.git(['update-ref', 'refs/remotes/origin/main', base]);
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('src/v.ts', VIOLATION);
  const found = /** @type {any[]} */ ((await pipeline(repo.root)).report.findings)[0];
  repo.write('baseline', { schema_version: 2, entries: [{ fingerprint: found.fingerprint, guardrail: found.guardrail, path: found.path, subject: found.subject, count: 1 }] });
  repo.commit('grow the baseline');
  for (const base of [undefined, 'origin/main']) {
    const r = await pipeline(repo.root, { base });
    assert.equal(r.exitCode, 0, shown(r));
    assert.equal(/** @type {any[]} */ (r.report.findings)[0].class, 'baselined');
    assert.equal(r.report.base_sha, null, 'check resolves no base when ARCH-RESERVED is not planned');
  }
});

test('Generator writes into the checkout: S2-WROTE names the file and the check that started a program', async () => {
  const repo = pipelineRepo({ files: { 'gen/items.mjs': writingGenerator('src/app.ts', 'export const app = 2;\n') } });
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 2, shown(r));
  const wrote = r.stdout.filter((l) => l.startsWith('[S2-WROTE] '));
  assert.equal(wrote.length, 1, shown(r));
  assert.match(/** @type {string} */ (wrote[0]), /^\[S2-WROTE\] src\/app\.ts was changed in the checkout during check \(1 path\(s\): src\/app\.ts\); the checks that started a program: registries — Instead: /);
  assert.deepEqual(/** @type {any} */ (r.report).diagnostics, wrote);
});

test('Token in the environment: a generator does not see GITHUB_TOKEN', async () => {
  const out = join(tempDir('square2-env-'), 'env.json');
  const repo = pipelineRepo({
    registries: [itemsRegistry('reg-items', { generator: { argv: ['node', 'gen/items.mjs', '--out-root', '{out}', out] } })],
    files: { 'gen/items.mjs': ENV_GENERATOR },
  });
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'ghp_not_a_real_token';
  try {
    const r = await pipeline(repo.root);
    assert.equal(r.exitCode, 0, shown(r));
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved;
  }
  const names = /** @type {string[]} */ (JSON.parse(readFileSync(out, 'utf8')));
  assert.ok(names.includes('PATH'));
  assert.ok(!names.includes('GITHUB_TOKEN'), names.join(' '));
});

test('Missing engine: dependency-cruiser that is not installed is S2-ENGINE-MISSING with a fix', async () => {
  const dir = copyMiniRepoV2();
  const r = await checkMini(dir, { only: ['S2-DEP-*'], resolveBin: undefined });
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, ['[S2-ENGINE-MISSING] dependency-cruiser is not installed in the repository (node_modules/dependency-cruiser) — Instead: install dependency-cruiser as a dev dependency of the repository (for example `pnpm add -D dependency-cruiser`) and run the install step first']);
});

test('Missing workspace tool: a uv workspace whose uv cannot be started is S2-TOOL', { skip: missingAny('pnpm', 'tsc') }, async () => {
  const repo = archRepo();
  const r = await pipeline(repo.root, { run: failingRun('uv', spawnError(), []) });
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(r.stdout.some((l) => l.startsWith('[S2-TOOL] ') && l.includes('uv')), shown(r));
  assert.equal(/** @type {any} */ (r.report.guardrails)['ARCH-UNIT'].unknown, true);
});

test('Same tree twice: the same lines and the same report bytes', async () => {
  const dir = copyMiniRepoV2();
  const one = await checkMini(dir);
  const two = await checkMini(dir, { concurrency: 1 });
  assert.equal(one.exitCode, 0, shown(one));
  assert.deepEqual(two.stdout, one.stdout);
  assert.deepEqual(two.stderr, one.stderr);
  assert.equal(two.text, one.text);
});

test('Message with a newline: the finding is still one line', async () => {
  const repo = pipelineRepo({ guardrails: [vendor('enforce', { check: { engine: 'pattern', options: { pattern: 'from .vendor.', message: 'imports\nthe vendor\r\n  package' } } })], registries: [] });
  repo.put('src/v.ts', VIOLATION);
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 1, shown(r));
  assert.deepEqual(r.stdout, [`[${ENGINE_ID}] src/v.ts:1 imports the vendor package — Instead: import the port in src/ports instead`]);
  for (const line of [...r.stdout, ...r.stderr]) assert.doesNotMatch(line, /[\r\n]/);
});

test('Broken guardrail: a guardrail that no longer fires on its bad fixture is S2-SELFTEST naming the id', async () => {
  const dir = copyMiniRepoV2();
  put(dir, '.square2/fixtures/S2-ROUTE-LANES/bad/routes/router.txt', 'orders.created fast\n');
  const r = await checkMini(dir);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, ['[S2-SELFTEST] S2-ROUTE-LANES did not fire on .square2/fixtures/S2-ROUTE-LANES/bad/ — Instead: fix the guardrail, its engine settings or the fixture so that the bad fixture is flagged']);
  assert.deepEqual(/** @type {any} */ (r.report).findings, [], 'nothing else runs after a failed self-test');
});
