import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { PATTERN_TIMEOUTS } from '../../src/checks/engines/pattern.mjs';
import { outcomeOf, runSelftest } from '../../src/kernel/run.mjs';
import { fakeRun } from '../support/engine-fakes.mjs';
import { TODAY, engineGuardrail } from '../support/model-fixture.mjs';
import { checkMini, copyMiniRepoV2, put, shown } from '../support/pipeline-fixture.mjs';
import { ENGINE_ID, builtinRecord, cleanup, pipeline, pipelineRepo, reservedEntry } from '../support/pipeline-repo.mjs';
import { archRepo, missingAny, spawnError, toolRun } from '../support/repo-fixture.mjs';

after(cleanup);

const TWICE = "import a from 'vendor'; import b from 'vendor';\n";
const LINE = `[${ENGINE_ID}] src/v.ts:1 matches from 'vendor' — Instead: import the port in src/ports instead`;

/**
 * @param {Awaited<ReturnType<typeof pipeline>>} r
 * @returns {Array<[string, boolean]>} each planned guardrail with its unknown flag
 */
function unknownFlags(r) {
  return Object.entries(/** @type {Record<string, { unknown: boolean }>} */ (r.report.guardrails)).map(([id, s]) => [id, s.unknown]);
}

test('two equal findings in one file are two lines, in enforce and in observe', async () => {
  const enforce = pipelineRepo({ guardrails: [engineGuardrail()], registries: [] });
  enforce.put('src/v.ts', TWICE);
  const r = await pipeline(enforce.root);
  assert.equal(r.exitCode, 1, shown(r));
  assert.deepEqual(r.stdout, [LINE, LINE]);
  assert.equal(r.stderr.at(-1), 'square2: failed (2 new, 0 stale)');
  const observe = pipelineRepo({ guardrails: [{ ...engineGuardrail(), state: 'observe' }], registries: [] });
  observe.put('src/v.ts', TWICE);
  const o = await pipeline(observe.root);
  assert.equal(o.exitCode, 0, shown(o));
  assert.deepEqual(o.stderr, [`advisory ${LINE}`, `advisory ${LINE}`, 'square2: ok (1 guardrails, 2 findings, all baselined, excepted or advisory)']);
});

test('a run that ends early marks every planned guardrail unknown: a base that does not exist', async () => {
  const repo = pipelineRepo({ guardrails: [builtinRecord('ARCH-RESERVED')], registries: [], reserved: [reservedEntry()], files: { 'migrations/001-init.sql': 'x\n' } });
  const r = await pipeline(repo.root, { base: 'absent' });
  assert.equal(r.exitCode, 2);
  assert.deepEqual(unknownFlags(r), [['ARCH-RESERVED', true]]);
});

test('a run that ends early marks every planned guardrail unknown: a failed self-test', async () => {
  const dir = copyMiniRepoV2();
  put(dir, '.square2/fixtures/S2-ROUTE-LANES/bad/routes/router.txt', 'orders.created fast\n');
  const r = await checkMini(dir);
  assert.equal(r.exitCode, 2);
  const flags = unknownFlags(r);
  assert.equal(flags.length, 6);
  for (const [id, flag] of flags) assert.equal(flag, true, id);
});

test('a run that ends early marks every planned guardrail unknown: a first snapshot that fails', async () => {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; } });
  repo.git(['update-index', '--add', '--cacheinfo', `160000,${repo.git(['rev-parse', 'HEAD'])},sub`]);
  mkdirSync(join(repo.root, 'sub'));
  writeFileSync(join(repo.root, 'sub', '.git'), 'gitdir: ../nowhere\n');
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 2);
  assert.match(/** @type {string} */ (r.stdout[0]), /^\[S2-TOOL\] git failed while taking the status of the tree: /);
  assert.deepEqual(unknownFlags(r), [[ENGINE_ID, true]]);
});

test('the write guard waits for a program that still runs after its check failed', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo();
  const real = toolRun([]);
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => {
    const tool = basename(/** @type {string} */ (argv[0]));
    if (tool === 'pnpm') throw spawnError();
    if (tool === 'uv') {
      await new Promise((resolve) => setTimeout(resolve, 600));
      writeFileSync(join(repo.root, 'tools/app/run.mjs'), 'export const late = 1;\n');
    }
    return real(argv, opts);
  };
  const r = await pipeline(repo.root, { run });
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(r.stdout.some((l) => l.startsWith('[S2-TOOL] cannot run pnpm')), shown(r));
  assert.ok(r.stdout.some((l) => l.startsWith('[S2-WROTE] tools/app/run.mjs was changed in the checkout during check (1 path(s): tools/app/run.mjs); the checks that started a program: units')), shown(r));
});

test('a guardrail that its check could not judge is not judged: its baseline entry is not stale', async (t) => {
  const saved = PATTERN_TIMEOUTS.perFileMs;
  PATTERN_TIMEOUTS.perFileMs = 300;
  t.after(() => { PATTERN_TIMEOUTS.perFileMs = saved; });
  const id = 'S2-SLOW-PATTERN';
  const slow = { ...engineGuardrail(), id, check: { engine: 'pattern', options: { pattern: '(?:a|aa)*c' } }, proof: { kind: 'decision', anchor: 'docs/decisions.md#no-vendor' } };
  const repo = pipelineRepo({
    guardrails: [slow],
    edit: (m) => {
      m.architecture = null;
      m.baseline = { schema_version: 2, entries: [{ fingerprint: fingerprint(id, 'src/old.ts', 'aac'), guardrail: id, path: 'src/old.ts', subject: 'aac', count: 1 }] };
    },
    files: { [`.square2/fixtures/${id}/bad/src/a.ts`]: 'aac\n', [`.square2/fixtures/${id}/good/src/a.ts`]: 'b\n', 'src/slow.ts': `${'a'.repeat(48)}!\n` },
  });
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.report.stale, []);
  assert.ok(!r.stdout.some((l) => l.startsWith('[S2-BASELINE-STALE]')), shown(r));
  repo.put('src/slow.ts', 'b\n');
  const judged = await pipeline(repo.root);
  assert.equal(judged.exitCode, 1, 'once judged, the entry is stale');
  assert.ok(judged.stdout.some((l) => l.startsWith('[S2-BASELINE-STALE] src/old.ts')), shown(judged));
});

test('outcomeOf drops the findings of a guardrail that its check lists as unknown, and refuses an id it was not given', () => {
  const a = /** @type {any} */ ({ id: 'S2-A-X', instead: 'fix a' });
  const b = /** @type {any} */ ({ id: 'S2-B-X', instead: 'fix b' });
  const out = outcomeOf('pattern', [a, b], {
    findings: [{ guardrail: 'S2-A-X', path: 'x.ts', subject: 's' }, { guardrail: 'S2-B-X', path: 'y.ts', subject: 't' }],
    version: 'v',
    unknown: ['S2-B-X'],
  });
  assert.deepEqual(out.unknown, ['S2-B-X']);
  assert.deepEqual(out.findings.map((f) => f.guardrail), ['S2-A-X']);
  assert.throws(() => outcomeOf('pattern', [a], { findings: [], version: 'v', unknown: ['S2-B-X'] }), (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED' && /lists the guardrail S2-B-X as unknown, which it was not given/.test(err.message));
  assert.throws(() => outcomeOf('pattern', [a], { findings: [{ guardrail: 'S2-B-X', path: 'y.ts', subject: 't' }], version: 'v', unknown: [] }), (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED');
  assert.throws(() => outcomeOf('pattern', [a], { findings: [] }), (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED');
});

test('the self-test sends all fixture trees of a check through one checkMany: one read of the dependency-cruiser config for the self-test and one for the tree', async () => {
  const dir = copyMiniRepoV2();
  /** @type {string[][]} */
  const starts = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    starts.push([...argv]);
    return fakeRun(argv, opts);
  };
  const r = await checkMini(dir, { run });
  assert.equal(r.exitCode, 0, shown(r));
  const reads = starts.filter((a) => a.includes('--eval') && (a.at(-1) ?? '').endsWith('.dependency-cruiser.cjs'));
  assert.equal(reads.length, 2);
  const lexer = starts.filter((a) => a.includes('--eval') && !(a.at(-1) ?? '').endsWith('.dependency-cruiser.cjs'));
  assert.ok(lexer.length >= 1);
});

test('runSelftest: a tree with a violation and good fixtures passes; a broken fixture is exit 2', async () => {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; } });
  repo.put('src/v.ts', TWICE);
  const ok = await runSelftest({ root: repo.root, today: TODAY, concurrency: 2 });
  assert.equal(ok.exitCode, 0, shown(ok));
  assert.deepEqual(ok.stdout, []);
  assert.equal(ok.stderr.at(-1), 'square2: selftest ok (1 engine guardrails fired on their bad fixtures and not on their good ones)');
  repo.put(`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`, 'export {};\n');
  const broken = await runSelftest({ root: repo.root, today: TODAY });
  assert.equal(broken.exitCode, 2);
  assert.deepEqual(broken.stdout, [`[S2-SELFTEST] ${ENGINE_ID} did not fire on .square2/fixtures/${ENGINE_ID}/bad/ — Instead: fix the guardrail, its engine settings or the fixture so that the bad fixture is flagged`]);
  repo.put('.square2/policy.json', '{}\n');
  const invalid = await runSelftest({ root: repo.root, today: TODAY });
  assert.equal(invalid.exitCode, 2);
  assert.ok(invalid.stdout.every((l) => l.startsWith('[S2-MODEL] ')), shown(invalid));
});
