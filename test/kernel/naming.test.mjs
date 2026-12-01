import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { classify, grow, mergeEntries } from '../../src/kernel/classify.mjs';
import { plan } from '../../src/kernel/plan.mjs';
import { ClockError, epochDay } from '../../src/base/clock.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { reportProblem } from '../../src/kernel/reports.mjs';
import { TODAY, guardrail } from '../support/kernel-fixture.mjs';

/**
 * @param {RegExp} names what the message must name
 * @returns {(err: unknown) => boolean}
 */
const engineFailed = (names) => (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED' && names.test(err.message);

const VENDOR = 'S2-DEP-VENDOR';
const EMPTY = { schema_version: /** @type {2} */ (2), entries: [] };

/** @returns {unknown[]} values that have no conversion to a text */
function textless() {
  const throwing = { toString() { throw new Error('no text'); } };
  return [Object.create(null), throwing, [Object.create(null)], Symbol('s')];
}

test('kernel sources never call String() on values', () => {
  for (const f of ['finding', 'classify']) {
    const src = readFileSync(new URL(`../../src/kernel/${f}.mjs`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bString\(/, f);
  }
});

test('finalizeFindings names a value without a text form in an S2-ENGINE-FAILED line', () => {
  for (const value of textless()) {
    assert.throws(() => finalizeFindings(/** @type {any} */ ([{ guardrail: value, path: 'a.ts', subject: 's' }]), [guardrail(VENDOR)]), engineFailed(/^finding 0 \((an object|a list|a symbol) "a\.ts"\) needs a text guardrail, path and subject$/));
    assert.throws(() => finalizeFindings(/** @type {any} */ ([{ guardrail: VENDOR, path: value, subject: 's' }]), [guardrail(VENDOR)]), engineFailed(/^finding 0 \("S2-DEP-VENDOR" (an object|a list|a symbol)\) needs/));
  }
  assert.throws(() => finalizeFindings(/** @type {any} */ ([{ guardrail: 7, path: true, subject: 's' }]), [guardrail(VENDOR)]), engineFailed(/^finding 0 \(7 true\) needs/));
});

test('classify names a date or an id without a text form in an S2-ENGINE-FAILED line', () => {
  /** @param {Record<string, unknown>} extra */
  const call = (extra) => classify(/** @type {any} */ ({ findings: [], guardrails: [guardrail(VENDOR)], baseline: EMPTY, exceptions: [], today: TODAY, judged: [VENDOR], planned: [VENDOR], complete: true, ...extra }));
  for (const value of textless()) {
    assert.throws(() => call({ today: value }), engineFailed(/^today is not a date \(YYYY-MM-DD\): (an object|a list|a symbol)$/));
    assert.throws(() => call({ planned: [value] }), engineFailed(/^planned holds (an object|a list|a symbol), which is no guardrail id$/));
  }
});

test('mergeEntries names a count without a text form in an S2-ENGINE-FAILED line', () => {
  const entry = { fingerprint: 'f'.repeat(64), guardrail: VENDOR, path: 'a.ts', subject: 's' };
  for (const value of textless()) {
    assert.throws(() => mergeEntries(/** @type {any} */ ([{ ...entry, count: value }])), engineFailed(/^the baseline entry S2-DEP-VENDOR a\.ts \(s\) has the count (an object|a list|a symbol), which is no whole number of 1 or more$/));
    assert.throws(() => mergeEntries(/** @type {any} */ ([{ ...entry, guardrail: value, count: 0 }])), engineFailed(/^the baseline entry (an object|a list|a symbol) a\.ts \(s\) has the count 0,/));
  }
  assert.throws(() => mergeEntries(/** @type {any} */ ([{ ...entry, count: 1.5 }])), engineFailed(/has the count 1\.5, which/));
});

test('the successors of the old core never call String() on values', () => {
  const files = ['model/evidence', 'model/guardrails', 'kernel/finding', 'kernel/classify', 'kernel/report', 'kernel/reports', 'base/clock', 'base/fingerprint', 'base/canonical-json', 'kernel/plan'];
  for (const f of files) {
    const src = readFileSync(new URL(`../../src/${f}.mjs`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bString\(/, f);
  }
});

test('reportProblem names a field without a text form instead of throwing', () => {
  const sha = 'a'.repeat(40);
  const base = { schema_version: 2, command: 'check', head_sha: sha, exit_code: 0 };
  assert.equal(reportProblem(JSON.stringify({ ...base, head_sha: { toString: 1 } }), sha), 'has no commit id of 40 to 64 hex digits in head_sha (an object)');
  assert.equal(reportProblem(JSON.stringify({ ...base, head_sha: [1] }), sha), 'has no commit id of 40 to 64 hex digits in head_sha (a list)');
  assert.equal(reportProblem(JSON.stringify({ ...base, exit_code: { toString: 1 } }), sha), 'is no finished check (exit_code an object)');
  assert.equal(reportProblem(JSON.stringify({ ...base, head_sha: 'xyz' }), sha), 'has no commit id of 40 to 64 hex digits in head_sha (xyz)');
  assert.equal(reportProblem(JSON.stringify({ ...base, exit_code: 2 }), sha), 'is no finished check (exit_code 2)');
});

test('mergeEntries and grow name a fingerprint without a text form in an S2-ENGINE-FAILED line', () => {
  for (const print of textless()) {
    const a = { fingerprint: print, guardrail: VENDOR, path: 'a.ts', subject: 's', count: 1 };
    const b = { ...a, guardrail: 'S2-OTHER-X' };
    assert.throws(() => mergeEntries(/** @type {any} */ ([a, b])), engineFailed(/^the baseline lists the fingerprint (an object|a list|a symbol) for S2-DEP-VENDOR a\.ts \(s\) and for S2-OTHER-X a\.ts \(s\)$/));
    const finding = { ...b, class: 'new', line: 1, occurrence: 0 };
    const baseline = { schema_version: 2, entries: [a] };
    assert.throws(() => grow(/** @type {any} */ (baseline), /** @type {any} */ ({ findings: [finding] }), { approval: 'A-1', approvals: /** @type {any} */ ([{ id: 'A-1' }]) }), engineFailed(/^the baseline lists the fingerprint (an object|a list|a symbol) for S2-DEP-VENDOR a\.ts \(s\), the finding is S2-OTHER-X a\.ts \(s\)$/));
  }
  const text = 'f'.repeat(64);
  assert.throws(() => mergeEntries([{ fingerprint: text, guardrail: VENDOR, path: 'a.ts', subject: 's', count: 1 }, { fingerprint: text, guardrail: 'S2-OTHER-X', path: 'a.ts', subject: 's', count: 1 }]), engineFailed(new RegExp(`^the baseline lists the fingerprint ${text} for S2-DEP-VENDOR a\\.ts \\(s\\) and for`)));
});

test('epochDay names a date without a text form in its ClockError', () => {
  for (const value of textless()) {
    assert.throws(() => epochDay(/** @type {any} */ (value)), (err) => err instanceof ClockError && /^invalid ISO date: (an object|a list|a symbol)$/.test(err.message));
  }
  assert.throws(() => epochDay('2026-02-30'), (err) => err instanceof ClockError && err.message === 'invalid ISO date: 2026-02-30');
  assert.throws(() => epochDay(/** @type {any} */ (20260101)), (err) => err instanceof ClockError && err.message === 'invalid ISO date: 20260101');
});

test('plan names an --only entry without a text form in an S2-USAGE line', () => {
  const usage = (/** @type {RegExp} */ names) => (/** @type {unknown} */ err) => err instanceof ToolError && err.code === 'S2-USAGE' && names.test(err.message);
  for (const value of textless()) {
    assert.throws(() => plan(/** @type {any} */ ({ guardrails: [] }), { only: /** @type {any} */ ([value]) }), usage(/^--only holds (an object|a list|a symbol), which is no glob$/));
  }
  assert.throws(() => plan(/** @type {any} */ ({ guardrails: [] }), { only: /** @type {any} */ ([7]) }), usage(/^--only holds 7, which is no glob$/));
  assert.throws(() => plan(/** @type {any} */ ({ guardrails: [] }), { only: /** @type {any} */ ([true]) }), usage(/^--only holds true, which is no glob$/));
});
