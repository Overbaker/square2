import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClockError } from '../../src/base/clock.mjs';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { PathError, fingerprint } from '../../src/base/fingerprint.mjs';
import { GlobError } from '../../src/base/glob.mjs';
import { classify, grow, shrink } from '../../src/kernel/classify.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { buildReport, serializeReport } from '../../src/kernel/report.mjs';
import { TODAY, approval, exception, guardrail, reportErrors, reportOf, run } from '../support/kernel-fixture.mjs';

/**
 * @param {RegExp} [names] what the message must name
 * @returns {(err: unknown) => boolean}
 */
const engineFailed = (names) => (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED' && (names === undefined || names.test(err.message));

const VENDOR = 'S2-DEP-VENDOR';
const EXT = 'S2-EXT-X';
const OBSERVED = 'S2-NEW-RULE';
const G = [guardrail(VENDOR), guardrail(EXT), guardrail(OBSERVED, 'observe'), guardrail('S2-OLD-RULE', 'retired')];
const EMPTY = { schema_version: /** @type {2} */ (2), entries: [] };

/** @param {Record<string, unknown>} extra */
function call(extra) {
  return classify(/** @type {any} */ ({ findings: [], guardrails: G, baseline: EMPTY, exceptions: [], today: TODAY, judged: [VENDOR], planned: [VENDOR, OBSERVED], complete: true, ...extra }));
}

test('an entry of a guardrail in enforce that check never plans is stale when the whole plan ran', () => {
  const e = { fingerprint: fingerprint(EXT, 'a.ts', 's'), guardrail: EXT, path: 'a.ts', subject: 's', count: 1 };
  const baseline = { schema_version: /** @type {2} */ (2), entries: [e] };
  const c = call({ baseline });
  assert.deepEqual(c.stale, [{ ...e, found: 0 }]);
  assert.deepEqual(shrink(baseline, c).entries, []);
  assert.deepEqual(call({ baseline, complete: false }).stale, []);
});

test('planned and judged are required lists of running guardrail ids, and every judged id is planned', () => {
  const cases = /** @type {Array<[Record<string, unknown>, RegExp]>} */ ([
    [{ planned: undefined }, /planned/],
    [{ judged: undefined }, /judged/],
    [{ planned: null }, /planned/],
    [{ judged: 'S2-DEP-VENDOR' }, /judged/],
    [{ planned: [VENDOR, 7] }, /planned holds 7/],
    [{ planned: [VENDOR, 'S2-GONE-RULE'] }, /S2-GONE-RULE.*not in the model/],
    [{ planned: [VENDOR, 'S2-OLD-RULE'] }, /S2-OLD-RULE.*in retired/],
    [{ judged: [VENDOR, 'S2-GONE-RULE'], complete: false }, /S2-GONE-RULE.*not planned/],
    [{ judged: [VENDOR, EXT] }, /S2-EXT-X.*not planned/],
  ]);
  for (const [extra, names] of cases) assert.throws(() => call(extra), engineFailed(names), JSON.stringify(extra));
  assert.deepEqual(call({ planned: new Set([VENDOR]), judged: new Set([VENDOR]) }).stale, []);
});

test('an observe guardrail that was planned and judged compares its entry with found 0', () => {
  const e = { fingerprint: fingerprint(OBSERVED, 'a.ts', 's'), guardrail: OBSERVED, path: 'a.ts', subject: 's', count: 1 };
  const baseline = { schema_version: /** @type {2} */ (2), entries: [e] };
  assert.deepEqual(call({ baseline, judged: [VENDOR, OBSERVED], complete: false }).stale, [{ ...e, found: 0 }]);
  assert.deepEqual(call({ baseline, judged: [VENDOR], complete: true }).stale, []);
});

test('a finding of a retired guardrail is refused also with an explicit plan', () => {
  const g = [guardrail('S2-OLD-RULE', 'retired')];
  const findings = finalizeFindings([{ guardrail: 'S2-OLD-RULE', path: 'a.ts', subject: 's' }], g);
  assert.throws(() => classify({ findings, guardrails: g, baseline: EMPTY, exceptions: [], today: TODAY, judged: [], planned: [], complete: true }), engineFailed(/S2-OLD-RULE.*retired/));
});

test('classify checks its input and names what is wrong', () => {
  const cases = /** @type {Array<[Record<string, unknown>, RegExp]>} */ ([
    [{ today: 'not-a-date' }, /today.*not-a-date/],
    [{ today: undefined }, /today/],
    [{ complete: 'yes' }, /complete/],
    [{ guardrails: null }, /guardrails/],
    [{ guardrails: [{ id: VENDOR }] }, /guardrail 0/],
    [{ guardrails: [...G, guardrail(VENDOR)] }, /S2-DEP-VENDOR stands twice/],
    [{ baseline: {} }, /baseline/],
    [{ baseline: { schema_version: 2, entries: [null] } }, /baseline entry 0/],
    [{ exceptions: null }, /exceptions/],
    [{ exceptions: [null] }, /exception 0/],
    [{ exceptions: [exception({ id: 'E-7', expires_at: '2026-02-30' })] }, /exception E-7 expires_at/],
    [{ exceptions: [exception({ id: 'E-8', created_at: 'soon' })] }, /exception E-8 created_at/],
    [{ exceptions: [exception({ id: 'E-9', scope: 7 })] }, /exception E-9.*scope/],
    [{ exceptions: [exception({ id: 'E-6', scope: '/abs/**' })] }, /exception E-6.*scope/],
    [{ exceptions: [exception({ id: 'E-5', fingerprint: 5 })] }, /exception E-5.*fingerprint/],
    [{ findings: null }, /findings/],
    [{ findings: [{ guardrail: VENDOR }] }, /finding 0/],
  ]);
  for (const [extra, names] of cases) assert.throws(() => call(extra), engineFailed(names), JSON.stringify(extra));
});

test('a wrapped error of a lower layer is the cause', () => {
  /** @param {() => unknown} fn @param {Function} type */
  const causeOf = (fn, type) => {
    try {
      fn();
    } catch (err) {
      assert.ok(err instanceof ToolError && err.code === 'S2-ENGINE-FAILED', String(err));
      assert.ok(err.cause instanceof type, `${String(err.cause)} is no ${type.name}`);
      return err;
    }
    assert.fail('no error');
  };
  causeOf(() => call({ today: '2026-02-30' }), ClockError);
  causeOf(() => call({ exceptions: [exception({ id: 'E-1', expires_at: '2026-13-01' })] }), ClockError);
  const glob = causeOf(() => call({ exceptions: [exception({ id: 'E-2', scope: '/abs/**' })] }), GlobError);
  assert.match(/** @type {Error} */ (glob).message, /E-2/);
  const path = causeOf(() => finalizeFindings([{ guardrail: VENDOR, path: '/etc/passwd', subject: 's' }], G), PathError);
  assert.match(/** @type {Error} */ (path).message, /finding 0 \(S2-DEP-VENDOR "\/etc\/passwd"\)/);
  causeOf(() => finalizeFindings([{ guardrail: VENDOR, path: 'a.ts', subject: 'x\u0000y' }], G), Error);
});

test('finalizeFindings checks its input', () => {
  assert.throws(() => finalizeFindings([], /** @type {any} */ (null)), engineFailed(/guardrails/));
  assert.throws(() => finalizeFindings([], /** @type {any} */ ([null])), engineFailed(/guardrail 0/));
  assert.throws(() => finalizeFindings(/** @type {any} */ (null), G), engineFailed(/list/));
  assert.throws(() => finalizeFindings(/** @type {any} */ ([{ guardrail: VENDOR, path: 'a.ts', subject: 's' }, 7]), G), engineFailed(/finding 1/));
  assert.throws(() => finalizeFindings(/** @type {any} */ ([{ guardrail: VENDOR, path: 3, subject: 's' }]), G), engineFailed(/finding 0/));
});

test('buildReport checks the shapes it walks', () => {
  const g = [guardrail(VENDOR)];
  const c = run({ raw: [], guardrails: g }).classification;
  const cases = /** @type {Array<[Record<string, unknown>, RegExp]>} */ ([
    [{ classification: null }, /classification/],
    [{ classification: { ...c, findings: [null] } }, /finding 0/],
    [{ classification: { ...c, expired: [null] } }, /expired exception 0/],
    [{ planned: null }, /planned/],
    [{ plan: { mode: 'all' } }, /plan/],
    [{ unknown: null }, /unknown/],
    [{ diagnostics: 'x' }, /diagnostics/],
    [{ engine_versions: null }, /engine_versions/],
  ]);
  for (const [extra, names] of cases) assert.throws(() => reportOf(c, g, /** @type {any} */ (extra)), engineFailed(names), JSON.stringify(extra));
  assert.throws(() => buildReport(/** @type {any} */ (null)), engineFailed());
});

/**
 * @param {Array<[string, unknown, unknown]>} changes
 */
function judgeReport(changes) {
  const g = [guardrail(VENDOR)];
  const policy = { base: 'a'.repeat(40), head: 'b'.repeat(40), merged_tree: 'c'.repeat(40), adoption: false, changes, digest: 'd'.repeat(64), approval: null };
  return /** @type {any} */ (reportOf(run({ raw: [], guardrails: g }).classification, g, /** @type {any} */ ({ command: 'judge', policy })));
}

test('a change value keeps its own key __proto__ and reads back the same', () => {
  const value = JSON.parse('{"__proto__":{"a":1},"x":2}');
  const report = judgeReport([['k', value, null]]);
  const kept = report.policy.changes[0][1];
  assert.ok(Object.hasOwn(kept, '__proto__'));
  assert.equal(Object.getPrototypeOf(kept), Object.prototype);
  assert.deepEqual(Object.keys(kept).sort(), ['__proto__', 'x']);
  const back = JSON.parse(serializeReport(report));
  assert.deepStrictEqual(back.policy.changes[0][1], JSON.parse('{"__proto__":{"a":1},"x":2}'));
  assert.deepStrictEqual(JSON.parse(serializeReport(report)), JSON.parse(JSON.stringify(report)));
});

test('a hole in a list becomes null and the text is JSON', () => {
  const holes = [, 42, , [, 1]];
  const report = judgeReport([['k', holes, null]]);
  assert.deepStrictEqual(report.policy.changes[0][1], [null, 42, null, [null, 1]]);
  const text = serializeReport(report);
  assert.deepStrictEqual(JSON.parse(text).policy.changes[0][1], [null, 42, null, [null, 1]]);
  assert.deepEqual(reportErrors(report), []);
});

test('a value used twice without holding itself is copied twice', () => {
  const shared = { a: [1, 2] };
  const report = judgeReport([['k', [shared, shared, { inner: shared }], shared]]);
  assert.deepStrictEqual(report.policy.changes[0], ['k', [{ a: [1, 2] }, { a: [1, 2] }, { inner: { a: [1, 2] } }], { a: [1, 2] }]);
  assert.deepStrictEqual(JSON.parse(serializeReport(report)).policy.changes[0], report.policy.changes[0]);
});

test('a change value may nest 64 levels and no deeper', () => {
  /** @param {number} depth */
  const nested = (depth) => {
    /** @type {unknown} */
    let v = 1;
    for (let i = 0; i < depth; i++) v = [v];
    return v;
  };
  const ok = judgeReport([['k', nested(64), null]]);
  assert.deepStrictEqual(JSON.parse(serializeReport(ok)).policy.changes[0][1], nested(64));
  assert.throws(() => judgeReport([['k', nested(65), null]]), engineFailed(/64 levels/));
  assert.throws(() => judgeReport([['k', nested(500), null]]), engineFailed(/64 levels/));
});

test('grow refuses a baseline entry that holds the fingerprint of a finding for another place', () => {
  const g = [guardrail(VENDOR)];
  const [f] = finalizeFindings([{ guardrail: VENDOR, path: 'a.ts', subject: 's' }], g);
  const forged = { schema_version: /** @type {2} */ (2), entries: [{ fingerprint: f.fingerprint, guardrail: VENDOR, path: 'b.ts', subject: 's', count: 1 }] };
  const copy = structuredClone(forged);
  assert.throws(() => grow(forged, { findings: [{ ...f, class: 'new' }] }, { approval: 'A-1', approvals: [approval('A-1')] }), engineFailed(/b\.ts.*a\.ts/));
  assert.deepEqual(forged, copy);
});

test('shrink never raises a count above what the entry had', () => {
  const e = { fingerprint: fingerprint(VENDOR, 'a.ts', 's'), guardrail: VENDOR, path: 'a.ts', subject: 's', count: 2 };
  const baseline = { schema_version: /** @type {2} */ (2), entries: [e] };
  assert.deepEqual(shrink(baseline, { stale: [{ ...e, found: 5 }] }).entries, [e]);
  assert.deepEqual(shrink(baseline, { stale: [{ ...e, found: 1 }] }).entries, [{ ...e, count: 1 }]);
  assert.deepEqual(shrink(baseline, { stale: [{ ...e, found: 0 }] }).entries, []);
});

test('a finding that is a list is S2-ENGINE-FAILED', () => {
  assert.throws(() => finalizeFindings(/** @type {any} */ ([[]]), G), engineFailed());
  const list = Object.assign([], { guardrail: VENDOR, path: 'a.ts', subject: 's', line: 1 });
  assert.throws(() => finalizeFindings(/** @type {any} */ ([list]), G), engineFailed(/^finding 0 must be an object$/));
});
