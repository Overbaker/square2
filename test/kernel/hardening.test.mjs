import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { baselineText, classify, grow, shrink } from '../../src/kernel/classify.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { buildReport, guardrailStats, serializeReport } from '../../src/kernel/report.mjs';
import { parseBaseline } from '../../src/model/evidence.mjs';
import { DIGEST, TODAY, approval, baselineOf, exception, guardrail, reportErrors, reportOf, run } from '../support/kernel-fixture.mjs';

const engineFailed = (/** @type {unknown} */ err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED';
const EMPTY = Object.freeze({ schema_version: /** @type {2} */ (2), entries: Object.freeze([]) });

/**
 * @param {string} id
 * @param {number} [count]
 * @param {string} [path]
 */
function entry(id, count = 1, path = 'a.ts') {
  return { fingerprint: fingerprint(id, path, 's'), guardrail: id, path, subject: 's', count };
}

test('an entry of a guardrail in enforce that the plan does not hold is stale when the whole plan ran', () => {
  const guardrails = [{ id: 'S2-A-B', state: 'enforce' }, { id: 'S2-EXT-X', state: 'enforce' }];
  const baseline = { schema_version: /** @type {2} */ (2), entries: [entry('S2-EXT-X')] };
  const c = classify({ findings: [], guardrails, baseline, exceptions: [], today: TODAY, judged: ['S2-A-B'], planned: ['S2-A-B'], complete: true });
  assert.deepEqual(c.stale.map((s) => [s.guardrail, s.count, s.found]), [['S2-EXT-X', 1, 0]]);
  assert.deepEqual(shrink(baseline, c).entries, []);
});

test('the stale rule over planned, judged and a complete plan', () => {
  const guardrails = [{ id: 'S2-A-B', state: 'enforce' }, { id: 'S2-O-B', state: 'observe' }];
  const baseline = { schema_version: /** @type {2} */ (2), entries: [entry('S2-A-B'), entry('S2-O-B')] };
  /**
   * @param {string[]} planned
   * @param {string[]} judged
   * @param {boolean} complete
   */
  const staleOf = (planned, judged, complete) =>
    classify({ findings: [], guardrails, baseline, exceptions: [], today: TODAY, planned, judged, complete }).stale.map((s) => `${s.guardrail}:${s.found}`);
  assert.deepEqual(staleOf(['S2-A-B', 'S2-O-B'], ['S2-A-B', 'S2-O-B'], true), ['S2-A-B:0', 'S2-O-B:0']);
  assert.deepEqual(staleOf(['S2-A-B', 'S2-O-B'], ['S2-A-B', 'S2-O-B'], false), ['S2-A-B:0', 'S2-O-B:0']);
  assert.deepEqual(staleOf(['S2-A-B', 'S2-O-B'], [], true), []);
  assert.deepEqual(staleOf(['S2-A-B', 'S2-O-B'], [], false), []);
  assert.deepEqual(staleOf([], [], true), ['S2-A-B:0', 'S2-O-B:0']);
  assert.deepEqual(staleOf([], [], false), []);
  assert.deepEqual(staleOf(['S2-A-B'], ['S2-A-B'], false), ['S2-A-B:0']);
  assert.deepEqual(staleOf(['S2-A-B'], ['S2-A-B'], true), ['S2-A-B:0', 'S2-O-B:0']);
});

test('a judged guardrail compares its entry with the tree', () => {
  const g = [guardrail('S2-A-B')];
  const findings = finalizeFindings([{ guardrail: 'S2-A-B', path: 'a.ts', subject: 's' }], g);
  const baseline = { schema_version: /** @type {2} */ (2), entries: [entry('S2-A-B', 3)] };
  const c = classify({ findings, guardrails: g, baseline, exceptions: [], today: TODAY, planned: ['S2-A-B'], judged: ['S2-A-B'], complete: false });
  assert.deepEqual(c.stale.map((s) => [s.count, s.found]), [[3, 1]]);
});

test('guardrailStats: classes and states must agree, and an id stands once in the plan', () => {
  const findings = finalizeFindings([{ guardrail: 'S2-A-B', path: 'a.ts', subject: 's' }], [guardrail('S2-A-B')]);
  /** @param {string} cls */
  const withClass = (cls) => ({ findings: findings.map((f) => ({ ...f, class: /** @type {any} */ (cls) })), stale: [], expired: [] });
  for (const state of ['retired', 'demoted', 'proposed']) {
    for (const cls of ['new', 'baselined', 'excepted', 'advisory']) {
      assert.throws(() => guardrailStats(withClass(cls), [{ id: 'S2-A-B', state }], []), engineFailed, `${state} ${cls}`);
    }
  }
  for (const cls of ['bogus', 'hits', 'state', 'unknown', 'toString', '']) {
    assert.throws(() => guardrailStats(withClass(cls), [{ id: 'S2-A-B', state: 'enforce' }], []), engineFailed, cls);
    assert.throws(() => guardrailStats(withClass(cls), [{ id: 'S2-A-B', state: 'observe' }], []), engineFailed, cls);
  }
  const twice = [{ id: 'S2-A-B', state: 'enforce' }, { id: 'S2-A-B', state: 'observe' }];
  assert.throws(() => guardrailStats(withClass('new'), twice, []), engineFailed);
  assert.throws(() => guardrailStats(withClass('new'), [...twice].reverse(), []), engineFailed);
  assert.throws(() => guardrailStats({ findings: [], stale: [], expired: [] }, twice, []), engineFailed);
  assert.equal(guardrailStats(withClass('new'), [{ id: 'S2-A-B', state: 'enforce' }], [])['S2-A-B'].hits, 1);
  assert.deepEqual(guardrailStats({ findings: [], stale: [], expired: [] }, [{ id: 'S2-A-B', state: 'retired' }], [])['S2-A-B'].hits, 0);
});

test('entries with one fingerprint that disagree, and counts that are no whole number of 1 or more, are refused', () => {
  const g = [guardrail('S2-A-B')];
  const e = entry('S2-A-B');
  const disagree = [{ ...e, subject: 't' }, { ...e, path: 'b.ts' }, { ...e, guardrail: 'S2-C-D' }];
  /** @param {any[]} entries */
  const calls = (entries) => {
    const baseline = { schema_version: /** @type {2} */ (2), entries };
    return [
      () => classify({ findings: [], guardrails: g, baseline, exceptions: [], today: TODAY, judged: ['S2-A-B'], planned: ['S2-A-B'], complete: true }),
      () => shrink(baseline, { stale: [] }),
      () => grow(baseline, { findings: [] }, { approval: 'A-1', approvals: [approval('A-1')] }),
      () => baselineText(baseline),
    ];
  };
  for (const other of disagree) {
    for (const order of [[e, other], [other, e]]) for (const call of calls(order)) assert.throws(call, engineFailed);
  }
  for (const count of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1']) {
    for (const call of calls([{ ...e, count }])) assert.throws(call, engineFailed, String(count));
  }
  for (const call of calls([{ ...e, count: Number.MAX_SAFE_INTEGER }, { ...e, count: 1 }])) assert.throws(call, engineFailed);
  assert.deepEqual(shrink({ schema_version: 2, entries: [e, { ...e }] }, { stale: [] }).entries, [{ ...e, count: 2 }]);
});

test('grow refuses to raise a count past the safe range and keeps the baseline', () => {
  const g = [guardrail('S2-A-B')];
  const findings = finalizeFindings([{ guardrail: 'S2-A-B', path: 'a.ts', subject: 's', line: 1 }, { guardrail: 'S2-A-B', path: 'a.ts', subject: 's', line: 2 }], g);
  const top = { schema_version: /** @type {2} */ (2), entries: [entry('S2-A-B', Number.MAX_SAFE_INTEGER - 1)] };
  const c = { findings: findings.map((f) => ({ ...f, class: /** @type {const} */ ('new') })) };
  const r = grow(top, c, { approval: 'A-1', approvals: [approval('A-1')] });
  assert.equal(r.baseline, top);
  assert.match(String(r.problem), /safe integer range/);
  const one = grow(top, { findings: c.findings.slice(0, 1) }, { approval: 'A-1', approvals: [approval('A-1')] });
  assert.equal(one.problem, null);
  assert.equal(one.baseline.entries[0].count, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(parseBaseline(baselineText(one.baseline)).problems, []);
});

test('shrink and grow leave the baseline they were given unchanged', () => {
  const g = [guardrail('S2-A-B')];
  const raw = [{ guardrail: 'S2-A-B', path: 'a.ts', subject: 's', line: 1 }, { guardrail: 'S2-A-B', path: 'b.ts', subject: 's', line: 1 }];
  const baseline = { schema_version: /** @type {2} */ (2), entries: [entry('S2-A-B', 2), entry('S2-A-B', 1, 'c.ts'), entry('S2-A-B', 1)] };
  const copy = structuredClone(baseline);
  const r = run({ raw, guardrails: g, baseline });
  const s = shrink(baseline, r.classification);
  assert.deepEqual(baseline, copy);
  const grown = grow(baseline, r.classification, { approval: 'A-1', approvals: [approval('A-1')] });
  assert.deepEqual(baseline, copy);
  assert.notEqual(grown.baseline.entries, baseline.entries);
  for (const e of grown.baseline.entries) assert.ok(!baseline.entries.includes(e));
  for (const e of s.entries) assert.ok(!baseline.entries.includes(e));
  const grownCopy = structuredClone(grown.baseline);
  shrink(grown.baseline, r.classification);
  grow(grown.baseline, r.classification, { approval: 'A-1', approvals: [approval('A-1')] });
  assert.deepEqual(grown.baseline, grownCopy);
});

test('expired exceptions are listed by id whatever their order', () => {
  const g = [guardrail('S2-DEP-VENDOR')];
  const exceptions = ['E-9', 'E-10', 'E-1', 'E-5'].map((id) => exception({ id, expires_at: '2026-11-01' }));
  const r = run({ raw: [], guardrails: g, exceptions });
  assert.deepEqual(r.classification.expired.map((x) => x.id), ['E-1', 'E-10', 'E-5', 'E-9']);
  assert.deepEqual(/** @type {any} */ (reportOf(r.classification, g)).expired_exceptions, ['E-1', 'E-10', 'E-5', 'E-9']);
  const reversed = run({ raw: [], guardrails: g, exceptions: [...exceptions].reverse() });
  assert.deepEqual(reversed.classification.expired.map((x) => x.id), ['E-1', 'E-10', 'E-5', 'E-9']);
});

/**
 * @param {Array<[string, unknown, unknown]>} changes
 * @param {Record<string, unknown>} [extra]
 */
function judgeReport(changes, extra = {}) {
  const g = [guardrail('S2-A-B')];
  const r = run({ raw: [], guardrails: g });
  const policy = { base: 'a'.repeat(40), head: 'b'.repeat(40), merged_tree: 'c'.repeat(40), adoption: false, changes, digest: 'd'.repeat(64), approval: null };
  return reportOf(r.classification, g, /** @type {any} */ ({ command: 'judge', policy, ...extra }));
}

test('the values of a change are made safe for JSON', () => {
  const report = /** @type {any} */ (judgeReport([
    ['k', [1, undefined, Number.NaN, -0, { a: undefined, b: Number.POSITIVE_INFINITY, c: -0 }], null],
    ['j', Number.NaN, undefined],
    ['i', -0, Number.NEGATIVE_INFINITY],
  ]));
  assert.deepEqual(reportErrors(report), []);
  assert.deepEqual(report.policy.changes, [['i', 0, null], ['j', null, null], ['k', [1, null, null, 0, { b: null, c: 0 }], null]]);
  const text = serializeReport(report);
  assert.deepEqual(JSON.parse(text).policy.changes, report.policy.changes);
  assert.ok(!text.includes('-0'));
});

test('changes with one key are ordered by their canonical text', () => {
  const a = serializeReport(judgeReport([['k', 1, 2], ['k', 3, 4], ['a', { y: 1, x: 2 }, null]]));
  const b = serializeReport(judgeReport([['a', { x: 2, y: 1 }, null], ['k', 3, 4], ['k', 1, 2]]));
  assert.equal(a, b);
  assert.deepEqual(JSON.parse(a).policy.changes.map((/** @type {unknown[]} */ c) => c.slice(0, 2)), [['a', { x: 2, y: 1 }], ['k', 1], ['k', 3]]);
});

test('a report that would break its schema is S2-ENGINE-FAILED and names the first error', () => {
  assert.throws(() => judgeReport([], { engine_versions: { x: Number.NaN } }), (err) => engineFailed(err) && /engine_versions\/x/.test(String(/** @type {Error} */ (err).message)));
  assert.throws(() => judgeReport([], { head_sha: undefined }), (err) => engineFailed(err) && /head_sha/.test(String(/** @type {Error} */ (err).message)));
  assert.throws(() => judgeReport([], { model_digest: 'abc' }), (err) => engineFailed(err) && /model_digest/.test(String(/** @type {Error} */ (err).message)));
  assert.throws(() => judgeReport([], { today: '30.11.2026' }), engineFailed);
  assert.throws(() => judgeReport(/** @type {any} */ ([['k', 1]])), engineFailed);
  assert.throws(() => judgeReport(/** @type {any} */ ([[7, 1, 2]])), engineFailed);
  assert.throws(() => judgeReport(/** @type {any} */ ('x')), engineFailed);
  const loop = /** @type {any[]} */ ([]);
  loop.push(loop);
  assert.throws(() => judgeReport([['k', loop, null]]), engineFailed);
  assert.throws(() => buildReport(/** @type {any} */ ({ command: 'check' })), engineFailed);
  const g = [guardrail('S2-A-B')];
  assert.throws(() => reportOf(run({ raw: [], guardrails: g }).classification, g, { model_digest: DIGEST.slice(1) }), engineFailed);
});

test('a report from a baseline at the repository path writes and loads', () => {
  const g = [guardrail('S2-A-B')];
  const raw = [{ guardrail: 'S2-A-B', path: '.', subject: 'lock' }];
  const first = run({ raw, guardrails: g });
  const grown = grow(EMPTY, first.classification, { approval: 'A-1', approvals: [approval('A-1')] });
  const again = run({ raw, guardrails: g, baseline: grown.baseline });
  assert.equal(again.exit, 0);
  assert.deepEqual(reportErrors(reportOf(again.classification, g)), []);
  assert.deepEqual(baselineOf(first.findings), grown.baseline);
});

test('classify turns a bad date or another fault into S2-ENGINE-FAILED', () => {
  const g = [guardrail('S2-DEP-VENDOR')];
  const findings = finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path: 'apps/legacy/a.ts', subject: 's' }], g);
  const base = { findings, guardrails: g, baseline: EMPTY, judged: ['S2-DEP-VENDOR'], planned: ['S2-DEP-VENDOR'], complete: true };
  assert.throws(() => classify({ ...base, exceptions: [exception({})], today: 'not a date' }), engineFailed);
  assert.throws(() => classify({ ...base, exceptions: [exception({ expires_at: '2026-02-30' })], today: TODAY }), engineFailed);
  assert.throws(() => classify(/** @type {any} */ ({ ...base, exceptions: null, today: TODAY })), engineFailed);
});
