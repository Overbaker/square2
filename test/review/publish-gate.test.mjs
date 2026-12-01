import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeGitHub } from '../support/review-github.mjs';
import { checkReport, cleanup, reportFinding, reviewCli, reviewRepo, shown } from '../support/review-repo.mjs';
import { GH } from '../support/review-e-repo.mjs';

after(cleanup);

const fp = (/** @type {string} */ c) => c.repeat(64);

/** @returns {{ fetch: typeof fetch, calls: string[] }} */
function countingNetwork() {
  /** @type {string[]} */
  const calls = [];
  return { calls, fetch: async (input) => { calls.push(String(input)); throw new Error('a test reached the network'); } };
}

/**
 * Run publish-gate on a report written into a new review repository.
 * @param {unknown} report
 * @param {{ fetch?: typeof fetch, fake?: FakeGitHub }} [o]
 */
async function gate(report, o = {}) {
  const repo = reviewRepo();
  writeFileSync(join(repo.root, 'report.json'), typeof report === 'string' ? report : JSON.stringify(report));
  return reviewCli(['publish-gate', '--report', 'report.json', '--branch', 'main'], { cwd: repo.root, env: GH, ...(o.fake ? { fake: o.fake } : { fetch: o.fetch }) });
}

test('publish-gate refuses a report of check --only: S2-PUBLISH, exit 2, nothing published, no network call', async () => {
  const net = countingNetwork();
  const r = await gate(checkReport({ mode: 'only', findings: [reportFinding({ fingerprint: fp('a') })] }), { fetch: net.fetch });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-PUBLISH\] the gate report covers only a part of the guardrails \(check --only\), so its findings cannot be published — Instead: /);
  assert.equal(r.stdout.trim().split('\n').length, 1);
  assert.deepEqual(net.calls, []);
});

test('publish-gate refuses a report that is not of version 2, and one of another command', async () => {
  const v1 = { schema_version: 1, head_sha: 'a'.repeat(40), catalogue_digest: 'c'.repeat(64), exit_code: 1, rules: {}, new_violations: [{ rule_id: 'S2-DEP-X', path: 'a.ts', line: 1, message: 'm', fingerprint: fp('a'), count: 1 }], observed: [], excepted: [], expired_exceptions: [] };
  for (const [report, line] of /** @type {Array<[unknown, RegExp]>} */ ([
    [v1, /^\[S2-PUBLISH\] the gate report is no report of version 2 \(at /],
    ['{"schema_version":', /^\[S2-PUBLISH\] gate report at report\.json is not JSON — /],
    [checkReport({ command: 'judge' }), /^\[S2-PUBLISH\] the gate report is a report of judge, not of check — /],
  ])) {
    const net = countingNetwork();
    const r = await gate(report, { fetch: net.fetch });
    assert.equal(r.code, 2, shown(r));
    assert.match(r.stdout, line);
    assert.deepEqual(net.calls, []);
  }
});

test('publish-gate on a report with exit_code 2: one line, nothing published, exit 0', async () => {
  const net = countingNetwork();
  const r = await gate(checkReport({ exit: 2 }), { fetch: net.fetch });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, 'publish-gate: the gate could not run (exit_code 2); nothing published\n');
  assert.deepEqual(net.calls, []);
});

test('publish-gate publishes every finding of class new, of any kind of guardrail, and no finding of another class', async () => {
  const fake = new FakeGitHub();
  const report = checkReport({
    findings: [
      reportFinding({ guardrail: 'S2-DEP-X', fingerprint: fp('1') }),
      reportFinding({ guardrail: 'ARCH-UNIT', path: 'packages/x', line: null, message: 'package x belongs to no unit', fingerprint: fp('2') }),
      reportFinding({ guardrail: 'S2-DEP-X', fingerprint: fp('3'), class: 'baselined' }),
      reportFinding({ guardrail: 'S2-OBS', fingerprint: fp('4'), class: 'advisory' }),
      reportFinding({ guardrail: 'S2-DEP-X', fingerprint: fp('5'), class: 'excepted', exception: 'E-1' }),
    ],
  });
  const r = await gate(report, { fake });
  assert.equal(r.code, 0, shown(r));
  const issues = fake.issues.filter((i) => i.labels.includes('square2:gate'));
  assert.deepEqual(issues.map((i) => i.title).sort(), ['ARCH-UNIT: package x belongs to no unit', 'S2-DEP-X: banned import']);
  assert.ok(issues.every((i) => i.body.includes('a'.repeat(40))));
  for (const other of [fp('3'), fp('4'), fp('5')]) assert.ok(!fake.issues.some((i) => i.body.includes(other)), other);
  assert.match(r.stdout, /published: 2 change\(s\), 2 created, digest posted/);
});
