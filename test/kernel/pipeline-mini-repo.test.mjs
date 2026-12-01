import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalDocument } from '../../src/base/canonical-json.mjs';
import { VERSION } from '../../src/base/version.mjs';
import { RECORDED_REPORT, TODAY, checkMini, cleanup, copyMiniRepoV2, edit, gitFixed, put, shown } from '../support/pipeline-fixture.mjs';

after(cleanup);

const LINE = /^\[[A-Z0-9-]+\] [^\n]+ — Instead: [^\n]+$/;
const TYPESCRIPT = /** @type {{ version: string }} */ (JSON.parse(readFileSync(new URL('../../node_modules/typescript/package.json', import.meta.url), 'utf8'))).version;

/**
 * The recorded report with the version of this tool and of the installed TypeScript, which the
 * recording cannot know.
 * @returns {string}
 */
function recorded() {
  const doc = JSON.parse(readFileSync(RECORDED_REPORT, 'utf8'));
  doc.tool.version = VERSION;
  doc.engine_versions.suppressions = `typescript ${TYPESCRIPT}`;
  return canonicalDocument(doc);
}

test('golden: check on the mini repository passes, and the report is the recorded one and repeatable', async () => {
  const dir = copyMiniRepoV2();
  const first = await checkMini(dir);
  assert.equal(first.exitCode, 0, shown(first));
  assert.deepEqual(first.stdout, []);
  assert.deepEqual(first.stderr, ['square2: ok (6 guardrails, 8 findings, all baselined, excepted or advisory)']);
  assert.equal(first.text, recorded());
  const doc = /** @type {any} */ (first.report);
  assert.equal(doc.head_sha, gitFixed(dir, ['rev-parse', 'HEAD']));
  assert.equal(doc.today, TODAY);
  assert.deepEqual(doc.findings.filter((/** @type {any} */ f) => f.class === 'excepted').map((/** @type {any} */ f) => [f.path, f.exception]), [['apps/web/legacy/old.ts', 'E-0001']]);
  assert.deepEqual(Object.keys(doc.engine_versions), ['command', 'depcruise', 'eslint', 'ruff', 'suppressions']);
  const second = await checkMini(dir, { concurrency: 1 });
  assert.equal(second.text, first.text);
});

test('without a baseline: a string-literal suppression and a test-only vendor import are not reported', async () => {
  const dir = copyMiniRepoV2();
  rmSync(join(dir, '.square2', 'baseline.json'));
  gitFixed(dir, ['add', '-A']);
  const r = await checkMini(dir);
  assert.equal(r.exitCode, 1, shown(r));
  for (const l of r.stdout) assert.match(l, LINE);
  assert.ok(!r.stdout.some((l) => l.includes('apps/web/src/index.ts:3')), 'string literal reported');
  assert.ok(!r.stdout.some((l) => l.includes('apps/web/test/')), 'test-only import reported');
  assert.ok(r.stdout.includes('[S2-DEP-NO-VENDOR] apps/web/src/db.ts imports pg — Instead: use the platform adapters instead of vendor SDKs'), shown(r));
  assert.ok(!r.stdout.some((l) => l.startsWith('[S2-SUPPRESS-BARE] python/pkg/mod.py')), 'documented noqa reported by the reason-required guardrail');
  assert.ok(r.stdout.some((l) => l.startsWith('[S2-SUPPRESS-UNREGISTERED] python/pkg/mod.py:8 has suppression noqa BLE001')), shown(r));
  assert.equal(r.stderr.at(-1), 'square2: failed (7 new, 0 stale)');
});

test('a banned import gives exit 1, and its removal exit 0', async () => {
  const dir = copyMiniRepoV2();
  put(dir, 'apps/web/src/store.ts', "import { WebSocket } from 'ws';\nexport const s = WebSocket;\n");
  const bad = await checkMini(dir);
  assert.equal(bad.exitCode, 1);
  assert.deepEqual(bad.stdout, ['[S2-DEP-NO-VENDOR] apps/web/src/store.ts imports ws — Instead: use the platform adapters instead of vendor SDKs']);
  put(dir, 'apps/web/src/store.ts', 'export const s = 1;\n');
  assert.equal((await checkMini(dir)).exitCode, 0);
});

test('a missing tool is exit 2 with a fix', async () => {
  const dir = copyMiniRepoV2();
  const r = await checkMini(dir, { resolveBin: undefined });
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(r.stdout.includes('[S2-ENGINE-MISSING] dependency-cruiser is not installed in the repository (node_modules/dependency-cruiser) — Instead: install dependency-cruiser as a dev dependency of the repository (for example `pnpm add -D dependency-cruiser`) and run the install step first'), shown(r));
  assert.ok(r.stdout.includes('[S2-ENGINE-MISSING] eslint is not installed in the repository (node_modules/eslint) — Instead: install eslint as a dev dependency of the repository (for example `pnpm add -D eslint`) and run the install step first'), shown(r));
  for (const l of r.stdout) assert.match(l, LINE);
});

test('exit 2: an invalid model and a failing self-test; exit 1: an expired exception', async () => {
  const dir = copyMiniRepoV2();
  edit(dir, '.square2/guardrails.json', (t) => t.replace('"instead": "use the logger"', '"instead": ""'));
  const invalid = await checkMini(dir);
  assert.equal(invalid.exitCode, 2, shown(invalid));
  assert.ok(invalid.stdout.length > 0 && invalid.stdout.every((l) => l.startsWith('[S2-MODEL] .square2/guardrails.json ')), shown(invalid));
  assert.deepEqual(/** @type {any} */ (invalid.report).plan.guardrails, []);
  gitFixed(dir, ['checkout', '--', '.square2/guardrails.json']);

  put(dir, '.square2/fixtures/S2-ROUTE-LANES/bad/routes/router.txt', 'orders.created fast\n');
  const selftest = await checkMini(dir);
  assert.equal(selftest.exitCode, 2);
  assert.match(selftest.stdout.join('\n'), /^\[S2-SELFTEST\] S2-ROUTE-LANES did not fire on \.square2\/fixtures\/S2-ROUTE-LANES\/bad\/ — Instead: /m);

  const dir2 = copyMiniRepoV2();
  const expired = await checkMini(dir2, { today: '2027-01-16' });
  assert.equal(expired.exitCode, 1);
  assert.ok(expired.stdout.includes('[S2-SUPPRESS-UNREGISTERED] apps/web/legacy/old.ts:1 has suppression eslint-disable — Instead: fix the cause, or register an exception in .square2/exceptions.json'));
});
