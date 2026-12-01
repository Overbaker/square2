import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { baselineText, classify, grow, shrink } from '../../src/kernel/classify.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { outputLines } from '../../src/kernel/report.mjs';
import { parseBaseline } from '../../src/model/evidence.mjs';
import { MODEL_FILES, readModelTexts } from '../../src/model/load.mjs';
import { TODAY, approval, baselineOf, exception, guardrail, run } from '../support/kernel-fixture.mjs';

const VENDOR = 'S2-DEP-VENDOR';
const SUPPRESS = 'S2-SUPPRESS-UNREGISTERED';
const OBSERVED = 'S2-NEW-RULE';
const G = [guardrail(VENDOR), guardrail(SUPPRESS), guardrail(OBSERVED, 'observe')];
const RAW = [
  { guardrail: VENDOR, path: 'apps/a.ts', subject: 'pg', line: 3 },
  { guardrail: VENDOR, path: 'apps/a.ts', subject: 'pg', line: 9 },
  { guardrail: VENDOR, path: 'apps/b.ts', subject: 'ws', line: 1 },
];
const V = finalizeFindings(RAW, G);

/**
 * @param {import('../../src/kernel/finding.mjs').FinalFinding[]} findings
 * @param {import('../../src/model/evidence.mjs').Baseline} baseline
 * @param {Partial<Parameters<typeof classify>[0]>} [extra]
 */
function classOf(findings, baseline, extra = {}) {
  return classify({ findings, guardrails: G, baseline, exceptions: [], today: TODAY, judged: [VENDOR, SUPPRESS], planned: [VENDOR, SUPPRESS], complete: true, ...extra });
}

test('diff: occurrences beyond the baseline count are new', () => {
  const c = classOf(V, baselineOf(V.slice(0, 1)));
  const baselined = c.findings.filter((f) => f.class === 'baselined');
  const fresh = c.findings.filter((f) => f.class === 'new');
  assert.equal(baselined.length, 1);
  assert.equal(baselined[0].line, 3);
  assert.deepEqual(fresh.map((f) => f.line), [9, 1]);
  assert.deepEqual(c.stale, []);
});

test('serialize/parse round trip and tamper detection', () => {
  const b = baselineOf(V);
  const text = baselineText(b);
  const parsed = parseBaseline(text);
  assert.deepEqual(parsed.problems, []);
  assert.deepEqual(parsed.baseline, b);
  assert.ok(text.endsWith('}\n'));
  assert.ok(!text.endsWith('\n\n'));
  assert.ok(parseBaseline(text.replace('"ws"', '"jose"')).problems.length > 0);
  assert.ok(parseBaseline('{').problems.length > 0);
  assert.ok(parseBaseline('{"schema_version":1,"entries":[]}').problems.length > 0);
  assert.equal(baselineText({ schema_version: 2, entries: [...b.entries].reverse() }), text);
});

test('shrink drops unobserved entries only', () => {
  const b = baselineOf(V);
  const s = shrink(b, classOf(V.slice(2), b));
  assert.equal(s.entries.length, 1);
  assert.equal(s.entries[0].subject, 'ws');
  assert.equal(s.entries[0].count, 1);
});

test('shrink lowers a count to what the tree has', () => {
  const b = baselineOf(V);
  const c = classOf(V.filter((f) => f.line !== 9), b);
  assert.deepEqual(c.stale.map((s) => [s.subject, s.count, s.found]), [['pg', 2, 1]]);
  const s = shrink(b, c);
  assert.deepEqual(s.entries.map((e) => [e.subject, e.count]).sort(), [['pg', 1], ['ws', 1]]);
  assert.deepEqual(classOf(V.filter((f) => f.line !== 9), s).stale, []);
});

test('grow needs an approval id that approvals.json holds', () => {
  const empty = { schema_version: /** @type {2} */ (2), entries: [] };
  const c = classOf(V, empty);
  for (const opts of [{ approvals: [approval('A-0001')] }, { approval: '', approvals: [approval('A-0001')] }, { approval: 'A-9', approvals: [approval('A-0001')] }]) {
    const r = grow(empty, c, opts);
    assert.equal(r.baseline, empty);
    assert.ok(r.problem);
  }
  const g = grow(empty, c, { approval: 'A-0001', approvals: [approval('A-0001')] });
  assert.equal(g.problem, null);
  assert.equal(g.baseline.entries.reduce((n, e) => n + e.count, 0), 3);
  assert.deepEqual(classOf(V, g.baseline).findings.map((f) => f.class), ['baselined', 'baselined', 'baselined']);
});

test('grow adds only the findings of class new', () => {
  const b = baselineOf(V.slice(0, 1));
  const findings = finalizeFindings([...RAW, { guardrail: OBSERVED, path: 'apps/c.ts', subject: 'x' }], G);
  const c = classOf(findings, b);
  const g = grow(b, c, { approval: 'A-1', approvals: [approval('A-1')] });
  assert.deepEqual(g.baseline, baselineOf(V));
});

test('exceptions cover the same guardrail and a matching scope, and the fingerprint when they name one', () => {
  const findings = finalizeFindings([
    { guardrail: VENDOR, path: 'apps/legacy/a.ts', subject: 'pg', line: 1 },
    { guardrail: VENDOR, path: 'apps/new/a.ts', subject: 'pg', line: 1 },
    { guardrail: SUPPRESS, path: 'apps/legacy/a.ts', subject: 'eslint-disable', line: 2 },
  ], G);
  const empty = { schema_version: /** @type {2} */ (2), entries: [] };
  const c = classOf(findings, empty, { exceptions: [exception({})] });
  assert.deepEqual(c.findings.filter((f) => f.class === 'excepted').map((f) => [f.path, f.exception]), [['apps/legacy/a.ts', 'E-0001']]);
  assert.equal(c.findings.filter((f) => f.class === 'new').length, 2);
  const pinned = classOf(findings, empty, { exceptions: [exception({ fingerprint: 'f'.repeat(64) })] });
  assert.equal(pinned.findings.filter((f) => f.class === 'excepted').length, 0);
  const exact = classOf(findings, empty, { exceptions: [exception({ fingerprint: fingerprint(VENDOR, 'apps/legacy/a.ts', 'pg') })] });
  assert.equal(exact.findings.filter((f) => f.class === 'excepted').length, 1);
});

test('the baseline comes before an exception, as in 0.1', () => {
  const findings = finalizeFindings([{ guardrail: VENDOR, path: 'apps/legacy/a.ts', subject: 'pg', line: 1 }, { guardrail: VENDOR, path: 'apps/legacy/a.ts', subject: 'pg', line: 2 }], G);
  const c = classOf(findings, baselineOf(findings.slice(0, 1)), { exceptions: [exception({})] });
  assert.deepEqual(c.findings.map((f) => f.class), ['baselined', 'excepted']);
});

test('the first live exception by id covers a finding', () => {
  const findings = finalizeFindings([{ guardrail: VENDOR, path: 'apps/legacy/a.ts', subject: 'pg' }], G);
  const c = classOf(findings, { schema_version: 2, entries: [] }, { exceptions: [exception({ id: 'E-9' }), exception({ id: 'E-2', scope: 'apps/**/a.ts' })] });
  assert.equal(c.findings[0].exception, 'E-2');
});

test('Expired exception: the finding is new and the run exits 1', () => {
  const raw = [{ guardrail: VENDOR, path: 'apps/legacy/a.ts', subject: 'pg', line: 1 }];
  const live = run({ raw, guardrails: G, exceptions: [exception({ expires_at: TODAY })] });
  assert.equal(live.classification.findings[0].class, 'excepted');
  assert.deepEqual(live.classification.expired, []);
  assert.equal(live.exit, 0);
  const expired = run({ raw, guardrails: G, exceptions: [exception({ expires_at: '2026-11-29' })] });
  assert.equal(expired.classification.findings[0].class, 'new');
  assert.deepEqual(expired.classification.expired.map((x) => x.id), ['E-0001']);
  assert.equal(expired.exit, 1);
});

test('Observe only: the finding is advisory, exit 0, on standard error', () => {
  const r = run({ raw: [{ guardrail: OBSERVED, path: 'src/a.ts', subject: 'x', line: 2, message: 'uses x' }], guardrails: [guardrail(OBSERVED, 'observe', 'use y')] });
  assert.equal(r.exit, 0);
  assert.equal(r.classification.findings[0].class, 'advisory');
  assert.deepEqual(outputLines(r.classification), { stdout: [], stderr: ['advisory [S2-NEW-RULE] src/a.ts:2 uses x — Instead: use y'] });
});

test('an advisory finding uses up no baseline count and no exception', () => {
  const g = [guardrail(OBSERVED, 'observe')];
  const findings = finalizeFindings([{ guardrail: OBSERVED, path: 'apps/legacy/a.ts', subject: 'x' }], g);
  const c = classify({ findings, guardrails: g, baseline: baselineOf(findings), exceptions: [exception({ guardrail: OBSERVED })], today: TODAY, judged: [], planned: [], complete: true });
  assert.equal(c.findings[0].class, 'advisory');
  assert.equal(c.findings[0].exception, undefined);
  assert.deepEqual(c.stale.map((s) => [s.guardrail, s.found]), [[OBSERVED, 0]]);
});

test('New finding: exit 1, one line on standard output', () => {
  const r = run({ raw: [{ guardrail: VENDOR, path: 'apps/x.ts', subject: 'pg', line: 3, message: 'imports pg' }], guardrails: [guardrail(VENDOR, 'enforce', 'use the platform adapters')] });
  assert.equal(r.exit, 1);
  assert.deepEqual(outputLines(r.classification), { stdout: ['[S2-DEP-VENDOR] apps/x.ts:3 imports pg — Instead: use the platform adapters'], stderr: [] });
});

test('Fixed violation, entry left: stale, exit 1, and exit 0 after shrink', () => {
  const baseline = baselineOf(V);
  const fixed = RAW.slice(0, 2);
  const r = run({ raw: fixed, guardrails: G, baseline });
  assert.equal(r.exit, 1);
  assert.deepEqual(r.classification.stale, [{ fingerprint: fingerprint(VENDOR, 'apps/b.ts', 'ws'), guardrail: VENDOR, path: 'apps/b.ts', subject: 'ws', count: 1, found: 0 }]);
  assert.deepEqual(outputLines(r.classification).stdout, ['[S2-BASELINE-STALE] apps/b.ts the baseline lists 1 of S2-DEP-VENDOR (ws), the tree has 0 — Instead: run square2 baseline shrink']);
  const after = run({ raw: fixed, guardrails: G, baseline: shrink(baseline, r.classification) });
  assert.equal(after.exit, 0);
  assert.deepEqual(after.classification.stale, []);
});

test('Grow without an approval: a problem and the baseline unchanged', () => {
  const baseline = baselineOf(V.slice(0, 1));
  const r = run({ raw: RAW, guardrails: G, baseline });
  const g = grow(baseline, r.classification, { approval: 'A-9', approvals: [approval('A-0001')] });
  assert.match(String(g.problem), /A-9/);
  assert.equal(g.baseline, baseline);
  assert.equal(baselineText(g.baseline), baselineText(baseline));
});

test('stale entries: only judged guardrails, and with a complete plan also the rest', () => {
  const g = [guardrail(VENDOR), guardrail(SUPPRESS), guardrail(OBSERVED, 'observe'), guardrail('S2-OLD-RULE', 'retired')];
  const entry = (/** @type {string} */ id) => ({ fingerprint: fingerprint(id, 'a.ts', 's'), guardrail: id, path: 'a.ts', subject: 's', count: 2 });
  const baseline = { schema_version: /** @type {2} */ (2), entries: [entry(VENDOR), entry(SUPPRESS), entry(OBSERVED), entry('S2-OLD-RULE'), entry('S2-GONE-RULE')] };
  const staleOf = (/** @type {string[]} */ judged, /** @type {boolean} */ complete) =>
    classify({ findings: [], guardrails: g, baseline, exceptions: [], today: TODAY, judged, planned: [VENDOR, SUPPRESS], complete }).stale.map((s) => s.guardrail);
  assert.deepEqual(staleOf([VENDOR], false), [VENDOR]);
  assert.deepEqual(staleOf([], false), []);
  assert.deepEqual(staleOf([VENDOR], true), [VENDOR, 'S2-GONE-RULE', OBSERVED, 'S2-OLD-RULE']);
  assert.deepEqual(staleOf([VENDOR, SUPPRESS], true), [VENDOR, 'S2-GONE-RULE', OBSERVED, 'S2-OLD-RULE', SUPPRESS]);
});

test('a finding of a guardrail that does not run is S2-ENGINE-FAILED', () => {
  const g = [guardrail('S2-OLD-RULE', 'retired')];
  const findings = finalizeFindings([{ guardrail: 'S2-OLD-RULE', path: 'a.ts', subject: 's' }], g);
  assert.throws(() => classify({ findings, guardrails: g, baseline: { schema_version: 2, entries: [] }, exceptions: [], today: TODAY, judged: [], complete: true }),
    (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED');
});

test('a finding at the repository path goes through grow, baselineText and readModelTexts', () => {
  const findings = finalizeFindings([{ guardrail: VENDOR, path: '.', subject: 'lock file' }], G);
  const empty = { schema_version: /** @type {2} */ (2), entries: [] };
  const g = grow(empty, classOf(findings, empty), { approval: 'A-1', approvals: [approval('A-1')] });
  assert.equal(g.problem, null);
  const text = baselineText(g.baseline);
  assert.deepEqual(parseBaseline(text).problems, []);
  const model = readModelTexts({ baseline: text }, { today: TODAY });
  assert.deepEqual(model.diagnostics.filter((d) => d.includes(MODEL_FILES.baseline)), []);
  assert.deepEqual(model.evidence.baseline.entries.map((e) => [e.path, e.count]), [['.', 1]]);
  assert.deepEqual(classOf(findings, model.evidence.baseline).findings.map((f) => f.class), ['baselined']);
});

test('entries with one fingerprint are merged for the stale rule and for shrink', () => {
  const [f] = V;
  const entry = { fingerprint: f.fingerprint, guardrail: f.guardrail, path: f.path, subject: f.subject, count: 1 };
  const baseline = { schema_version: /** @type {2} */ (2), entries: [entry, { ...entry }] };
  const c = classOf([f], baseline);
  assert.deepEqual(c.findings.map((x) => x.class), ['baselined']);
  assert.deepEqual(c.stale, [{ ...entry, count: 2, found: 1 }]);
  const s = shrink(baseline, c);
  assert.deepEqual(s.entries, [{ ...entry, count: 1 }]);
  assert.deepEqual(classOf([f], s).stale, []);
});

test('grow adds the new findings and not the ones a live exception covers', () => {
  const findings = finalizeFindings([
    { guardrail: VENDOR, path: 'apps/legacy/a.ts', subject: 'pg', line: 1 },
    { guardrail: VENDOR, path: 'apps/new/a.ts', subject: 'pg', line: 1 },
  ], G);
  const empty = { schema_version: /** @type {2} */ (2), entries: [] };
  const c = classOf(findings, empty, { exceptions: [exception({})] });
  assert.deepEqual(c.findings.map((x) => [x.path, x.class]), [['apps/legacy/a.ts', 'excepted'], ['apps/new/a.ts', 'new']]);
  const g = grow(empty, c, { approval: 'A-1', approvals: [approval('A-1')] });
  assert.deepEqual(g.baseline.entries.map((e) => [e.path, e.count]), [['apps/new/a.ts', 1]]);
});

test('a guardrail moved from enforce to observe with its entry left: stale, exit 1, and exit 0 after shrink', () => {
  const raw = [{ guardrail: VENDOR, path: 'apps/a.ts', subject: 'pg', line: 3 }];
  const before = run({ raw, guardrails: [guardrail(VENDOR)] });
  const baseline = baselineOf(before.findings);
  assert.equal(run({ raw, guardrails: [guardrail(VENDOR)], baseline }).exit, 0);
  const moved = [guardrail(VENDOR, 'observe')];
  const after = run({ raw, guardrails: moved, baseline });
  assert.deepEqual(after.classification.findings.map((f) => f.class), ['advisory']);
  assert.deepEqual(after.classification.stale.map((s) => [s.guardrail, s.count, s.found]), [[VENDOR, 1, 0]]);
  assert.equal(after.exit, 1);
  const shrunk = shrink(baseline, after.classification);
  assert.deepEqual(shrunk.entries, []);
  const again = run({ raw, guardrails: moved, baseline: shrunk });
  assert.equal(again.exit, 0);
  assert.deepEqual(again.classification.stale, []);
});

test('the baseline counts findings as a multiset, not by the values of their occurrence indexes', () => {
  const [f] = finalizeFindings([{ guardrail: VENDOR, path: 'apps/a.ts', subject: 'pg', line: 3 }], G);
  const gappy = [{ ...f, occurrence: 5 }, { ...f, occurrence: 7, line: 9 }];
  const c = classOf(gappy, baselineOf([f]));
  assert.equal(c.findings.filter((x) => x.class === 'baselined').length, 1);
  assert.equal(c.findings.filter((x) => x.class === 'new').length, 1);
});
