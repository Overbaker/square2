import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { PATTERN_TIMEOUTS } from '../../src/checks/engines/pattern.mjs';
import { fakeRun } from '../support/engine-fakes.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { checkMini, cleanup, copyMiniRepoV2, edit, put, shown } from '../support/pipeline-fixture.mjs';
import { ENGINE_ID, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';

after(cleanup);

/** The guardrails of the mini repository by the tool whose output decides them. */
const BY_TOOL = Object.freeze({
  command: ['S2-ROUTE-LANES'],
  depcruise: ['S2-DEP-NO-VENDOR'],
  eslint: ['S2-LINT-NO-CONSOLE'],
  ruff: ['S2-PY-BANNED-IMPORT'],
});

/** @typedef {keyof typeof BY_TOOL} Tool */

/**
 * @param {string[]} argv
 * @returns {Tool | null} the tool of the mini repository that a start runs
 */
function toolOf(argv) {
  if (argv.includes('--version')) return null;
  if (argv[0] === 'fake-depcruise') return 'depcruise';
  if (argv[0] === 'fake-eslint') return 'eslint';
  if (argv[0] === 'ruff') return 'ruff';
  if (argv[1] === 'scripts/check-routes.mjs') return 'command';
  return null;
}

/** @type {Record<Tool, string>} */
const SILENT = { command: '', depcruise: '{"summary":{"violations":[]}}', eslint: '[]', ruff: '[]' };

/**
 * A runner in which the given tools report nothing; everything else is the fake of engine-fakes.mjs.
 * @param {readonly Tool[]} silenced
 * @returns {import('../../src/base/process.mjs').Run}
 */
function silencing(silenced) {
  return async (argv, opts) => {
    const tool = toolOf(argv);
    if (tool !== null && silenced.includes(tool)) return { code: 0, signal: null, stdout: SILENT[tool], stderr: '' };
    return fakeRun(argv, opts);
  };
}

const DIR = copyMiniRepoV2();

test('a check that reports nothing makes the self-test fail for exactly its guardrails', async () => {
  const tools = /** @type {Tool[]} */ (Object.keys(BY_TOOL));
  await fc.assert(
    fc.asyncProperty(fc.subarray(tools, { minLength: 1 }), async (silenced) => {
      const r = await checkMini(DIR, { run: silencing(silenced) });
      assert.equal(r.exitCode, 2, shown(r));
      const dead = r.stdout.map((l) => /^\[S2-SELFTEST\] (\S+) did not fire/.exec(l)?.[1]).filter(Boolean).sort();
      assert.deepEqual(dead, silenced.flatMap((t) => BY_TOOL[t]).sort());
      assert.equal(r.stdout.length, dead.length, shown(r));
    }),
    { numRuns: 15 },
  );
});

test('a guardrail that fires on its good fixture fails the self-test', async () => {
  const always = JSON.stringify({ summary: { violations: [{ from: 'apps/x/src/a.ts', to: 'pg', unresolvedTo: 'pg', rule: { name: 'no-vendor', severity: 'error' } }] } });
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async (argv, opts) => (toolOf(argv) === 'depcruise' ? { code: 1, signal: null, stdout: always, stderr: '' } : fakeRun(argv, opts));
  const r = await checkMini(DIR, { only: ['S2-DEP-*'], run });
  assert.equal(r.exitCode, 2);
  assert.deepEqual(r.stdout, ['[S2-SELFTEST] S2-DEP-NO-VENDOR fired on .square2/fixtures/S2-DEP-NO-VENDOR/good/ (apps/x/src/a.ts pg) — Instead: narrow the guardrail so that the good fixture stays clean, or fix the fixture']);
});

test('a bad fixture that does not fire because a global exclude hides its file names the glob', async () => {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; m.policy.generated = ['src/a*.ts']; } });
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 2, shown(r));
  assert.deepEqual(r.stdout, [`[S2-SELFTEST] ${ENGINE_ID} did not fire on .square2/fixtures/${ENGINE_ID}/bad/; its file src/a.ts matches the exclude "src/a*.ts" (policy.generated, the vendored copy or a default), so no engine reads it — Instead: fix the guardrail, its engine settings or the fixture so that the bad fixture is flagged`]);
});

test('the self-test starts each tool as few times as the batch allows; the version is asked once for each check', async () => {
  const dir = copyMiniRepoV2();
  const extra = ['S2-LINT-B', 'S2-LINT-C'];
  edit(dir, '.square2/guardrails.json', (text) => {
    const doc = JSON.parse(text);
    const lint = doc.guardrails.find((/** @type {any} */ g) => g.id === 'S2-LINT-NO-CONSOLE');
    doc.guardrails.push(...extra.map((id) => ({ ...lint, id, proof: { kind: 'decision', anchor: 'docs/decisions.md#s2-lint-no-console' } })));
    doc.guardrails.sort((/** @type {any} */ a, /** @type {any} */ b) => (a.id < b.id ? -1 : 1));
    return `${JSON.stringify(doc, null, 2)}\n`;
  });
  for (const id of extra) {
    put(dir, `.square2/fixtures/${id}/bad/apps/a.ts`, 'console.log(1);\n');
    put(dir, `.square2/fixtures/${id}/good/apps/a.ts`, 'export const ok = 1;\n');
  }
  /** @type {string[][]} */
  const starts = [];
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    starts.push([...argv]);
    return fakeRun(argv, opts);
  };
  const r = await checkMini(dir, { run });
  assert.equal(r.exitCode, 0, shown(r));
  const lint = starts.filter((a) => a[0] === 'fake-eslint');
  assert.equal(lint.filter((a) => a.includes('--version')).length, 1);
  assert.equal(lint.filter((a) => a.includes('--stdin')).length, 6, 'one start for each fixture file of the three guardrails');
  assert.equal(lint.filter((a) => !a.includes('--stdin') && !a.includes('--version')).length, 1, 'one batch for the tree');
  const cruise = starts.filter((a) => a[0] === 'fake-depcruise' && !a.includes('--version'));
  assert.equal(cruise.length, 3, 'one cruise for each fixture tree that holds a file in scope, and one for the tree');
});

test('a guardrail whose result is unknown is exit 2 and never "no finding"', async (t) => {
  const saved = PATTERN_TIMEOUTS.perFileMs;
  PATTERN_TIMEOUTS.perFileMs = 300;
  t.after(() => { PATTERN_TIMEOUTS.perFileMs = saved; });
  const slow = { ...engineGuardrail(), id: 'S2-SLOW-PATTERN', check: { engine: 'pattern', options: { pattern: '(?:a|aa)*c' } }, proof: { kind: 'decision', anchor: 'docs/decisions.md#no-vendor' } };
  const repo = pipelineRepo({
    guardrails: [engineGuardrail(), slow],
    edit: (m) => { m.architecture = null; },
    files: {
      '.square2/fixtures/S2-SLOW-PATTERN/bad/src/a.ts': 'aac\n',
      '.square2/fixtures/S2-SLOW-PATTERN/good/src/a.ts': 'b\n',
      'src/slow.ts': `${'a'.repeat(48)}!\n`,
      'src/v.ts': "import x from 'vendor';\n",
    },
  });
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(r.stdout.includes('[S2-ENGINE-FAILED] guardrail S2-SLOW-PATTERN could not be judged by the check pattern in this run — Instead: see the notice of the check, fix the cause and run again'), shown(r));
  assert.ok(r.stdout.includes(`[${ENGINE_ID}] src/v.ts:1 matches from 'vendor' — Instead: import the port in src/ports instead`), 'a healthy guardrail keeps its finding');
  assert.ok(r.stderr.some((l) => l.startsWith('[S2-PATTERN-TIMEOUT] guardrail S2-SLOW-PATTERN')), shown(r));
  const stats = /** @type {any} */ (r.report.guardrails)['S2-SLOW-PATTERN'];
  assert.deepEqual(stats, { state: 'enforce', hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0, unknown: true });
  assert.equal(r.stderr.at(-1), `square2: cannot give a verdict (${r.stdout.filter((l) => l.startsWith('[S2-ENGINE-FAILED]')).length} problem(s))`);

  repo.put('src/slow.ts', 'b\n');
  repo.put('.square2/fixtures/S2-SLOW-PATTERN/good/src/a.ts', `${'a'.repeat(48)}!\n`);
  const fixture = await pipeline(repo.root);
  assert.equal(fixture.exitCode, 2);
  assert.ok(fixture.stdout.some((l) => l.startsWith('[S2-SELFTEST] S2-SLOW-PATTERN could not be judged on .square2/fixtures/S2-SLOW-PATTERN/good/')), shown(fixture));
});
