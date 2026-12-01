import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { isExpired, isOverWideScope, parseApprovals, parseBaseline, parseExceptions, splitByExpiry } from '../../src/model/evidence.mjs';
import { MODEL_FILES, readModelTexts } from '../../src/model/load.mjs';
import { ENGINE_ID, EXTERNAL_ID, TODAY, baseModel, modelTexts } from '../support/model-fixture.mjs';

const GUARDRAILS = [{ id: 'S2-DEP-VENDOR', state: 'enforce' }, { id: 'S2-SUPPRESS-UNREGISTERED', state: 'enforce' }, { id: 'S2-NEW-RULE', state: 'observe' }];
const BASE = Object.freeze({
  id: 'E-0001',
  guardrail: 'S2-DEP-VENDOR',
  scope: 'apps/legacy/**',
  reason: 'migration in progress',
  owner: 'team-core',
  adr: 'ADR-12',
  created_at: '2026-11-01',
  expires_at: '2026-12-01',
});

/**
 * @param {unknown[]} exceptions
 * @param {number} [maxTtlDays]
 */
function check(exceptions, maxTtlDays = 90) {
  return parseExceptions(JSON.stringify({ schema_version: 2, exceptions }), { guardrails: GUARDRAILS, today: TODAY, maxTtlDays });
}

/**
 * @param {ReturnType<typeof check>} res
 * @param {string} needle
 */
function assertInvalid(res, needle) {
  assert.equal(res.exceptions.length, 0);
  assert.ok(res.problems.length >= 1);
  assert.ok(res.problems.some((p) => p.includes(needle)), `${needle} not in ${res.problems.join(' | ')}`);
}

test('valid exception', () => {
  const res = check([BASE]);
  assert.deepEqual(res.problems, []);
  assert.deepEqual(res.exceptions, [BASE]);
});

test('an empty list means no exceptions', () => {
  assert.deepEqual(check([]), { exceptions: [], problems: [] });
});

for (const scope of ['**', '*', '**/*', './**', '*/**', '/**']) {
  test(`over-wide scope ${scope}`, () => assertInvalid(check([{ ...BASE, scope }]), 'is too wide'));
}

test('a scope that leaves the repository is refused', () => {
  assertInvalid(check([{ ...BASE, scope: 'apps/../x' }]), 'is not a repo-relative glob');
  assert.equal(isOverWideScope('apps/**'), false);
});

test('TTL of 120 days over the cap of 90', () => {
  assertInvalid(check([{ ...BASE, created_at: '2026-11-01', expires_at: '2027-03-01' }]), 'TTL 120 days exceeds the cap of 90');
});

test('TTL exactly at the cap is allowed', () => {
  assert.equal(check([{ ...BASE, created_at: '2026-11-01', expires_at: '2027-01-30' }]).exceptions.length, 1);
});

test('the cap comes from max_exception_ttl_days', () => {
  assertInvalid(check([BASE], 20), 'exceeds the cap of 20');
  const m = baseModel();
  m.policy.max_exception_ttl_days = 20;
  m.exceptions = { schema_version: 2, exceptions: [{ ...BASE, guardrail: ENGINE_ID }] };
  const t = modelTexts(m);
  const res = readModelTexts(Object.fromEntries(Object.entries(MODEL_FILES).map(([k, p]) => [k, t[p] ?? null])), { today: TODAY });
  assert.ok(res.diagnostics.some((d) => d.startsWith('[S2-MODEL] .square2/exceptions.json exception E-0001 TTL 30 days exceeds the cap of 20')), res.diagnostics.join('\n'));
});

for (const field of ['id', 'guardrail', 'scope', 'reason', 'owner', 'adr', 'created_at', 'expires_at']) {
  test(`missing ${field}`, () => {
    const e = /** @type {Record<string, unknown>} */ ({ ...BASE });
    delete e[field];
    assertInvalid(check([e]), `lacks required property "${field}"`);
  });
}

test('unknown guardrail', () => assertInvalid(check([{ ...BASE, guardrail: 'S2-NOPE-X' }]), 'names the unknown guardrail S2-NOPE-X'));
test('a guardrail that is not in enforce', () => assertInvalid(check([{ ...BASE, guardrail: 'S2-NEW-RULE' }]), 'names the guardrail S2-NEW-RULE, which is in observe, not in enforce'));
test('the key rule_id is gone', () => assertInvalid(check([{ ...BASE, rule_id: 'S2-DEP-VENDOR' }]), '/rule_id is not an allowed property'));
test('non-ISO date', () => assertInvalid(check([{ ...BASE, expires_at: '2026-13-01' }]), 'expires_at must be YYYY-MM-DD'));
test('expires before created', () => assertInvalid(check([{ ...BASE, expires_at: '2026-10-01' }]), 'before created_at'));
test('created in the future', () => assertInvalid(check([{ ...BASE, created_at: '2026-12-01', expires_at: '2026-12-05' }]), 'created_at is in the future'));
test('unknown field', () => assertInvalid(check([{ ...BASE, colour: 'red' }]), '/colour is not an allowed property'));
test('bad fingerprint', () => assertInvalid(check([{ ...BASE, fingerprint: 'abc' }]), '/fingerprint must match'));
test('renews itself', () => assertInvalid(check([{ ...BASE, renews: 'E-0001' }]), 'renews must name a different id'));
test('integer id is not a string', () => assertInvalid(check([{ ...BASE, id: 7 }]), '/id must be string'));

test('duplicate ids', () => {
  const res = check([BASE, { ...BASE }]);
  assert.equal(res.exceptions.length, 0);
  assert.equal(res.problems.length, 2);
  assert.ok(res.problems.every((d) => d.startsWith('exception E-0001 ') && d.includes('duplicate id')));
});

test('not JSON, or the wrong shape', () => {
  for (const text of ['exceptions:\n  - id: x\n', '[]', '{"exceptions":[]}', '{"schema_version":2,"exceptions":[],"other":1}', '{"schema_version":1,"exceptions":[]}']) {
    const res = parseExceptions(text, { guardrails: GUARDRAILS, today: TODAY, maxTtlDays: 90 });
    assert.equal(res.exceptions.length, 0);
    assert.ok(res.problems.length > 0, text);
  }
});

test('renewal as a new id with renews is accepted, sorted by id', () => {
  const res = check([{ ...BASE, id: 'E-0002', renews: 'E-0001', created_at: '2026-11-15', expires_at: '2027-01-15' }, BASE]);
  assert.deepEqual(res.problems, []);
  assert.deepEqual(res.exceptions.map((e) => e.id), ['E-0001', 'E-0002']);
  assert.equal(res.exceptions[1]?.renews, 'E-0001');
});

test('expiry: live through the end of expires_at, expired on any later date', () => {
  assert.equal(isExpired({ expires_at: '2026-12-01' }, '2026-12-02'), true);
  assert.equal(isExpired({ expires_at: '2026-12-01' }, '2026-12-01'), false);
  const { live, expired } = splitByExpiry(check([BASE, { ...BASE, id: 'E-0002', expires_at: '2026-12-20' }]).exceptions, '2026-12-02');
  assert.deepEqual(expired.map((e) => e.id), ['E-0001']);
  assert.deepEqual(live.map((e) => e.id), ['E-0002']);
});

test('an expired exception is no model problem', () => {
  const res = parseExceptions(JSON.stringify({ schema_version: 2, exceptions: [BASE] }), { guardrails: GUARDRAILS, today: '2027-01-01', maxTtlDays: 90 });
  assert.deepEqual(res.problems, []);
});

test('today is required', () => {
  assert.throws(() => parseExceptions('{}', { guardrails: [], today: 'soon', maxTtlDays: 90 }), TypeError);
});

test('an exception for a guardrail in observe is [S2-MODEL]; one for an external guardrail in enforce is kept', () => {
  const m = baseModel();
  /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).state = 'observe';
  m.exceptions = { schema_version: 2, exceptions: [{ ...BASE, guardrail: ENGINE_ID }, { ...BASE, id: 'E-0002', guardrail: EXTERNAL_ID }] };
  const t = modelTexts(m);
  const res = readModelTexts(Object.fromEntries(Object.entries(MODEL_FILES).map(([k, p]) => [k, t[p] ?? null])), { today: TODAY });
  assert.ok(res.diagnostics.some((d) => d.startsWith(`[S2-MODEL] .square2/exceptions.json exception E-0001 names the guardrail ${ENGINE_ID}, which is in observe, not in enforce`)), res.diagnostics.join('\n'));
  assert.deepEqual(res.evidence.exceptions.map((e) => e.id), ['E-0002']);
});

/** @param {string} guardrail @param {string} path @param {string} subject @param {number} [count] */
const entry = (guardrail, path, subject, count = 1) => ({ fingerprint: fingerprint(guardrail, path, subject), guardrail, path, subject, count });

test('baseline: sorted unique fingerprints that match their guardrail, path and subject', () => {
  const entries = [entry('S2-DEP-VENDOR', 'src/a.ts', 'vendor'), entry('S2-DEP-VENDOR', 'src/b.ts', 'vendor', 2)].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1));
  const good = parseBaseline(JSON.stringify({ schema_version: 2, entries }));
  assert.deepEqual(good.problems, []);
  assert.equal(good.baseline.entries.length, 2);
  /** @type {Array<[unknown, string]>} */
  const bad = [
    [{ schema_version: 2, entries: [...entries].reverse() }, 'is out of order'],
    [{ schema_version: 2, entries: [entries[0], entries[0]] }, 'repeats the fingerprint'],
    [{ schema_version: 2, entries: [{ ...entries[0], subject: 'other' }] }, 'fingerprint does not match'],
    [{ schema_version: 2, entries: [{ ...entry('S2-DEP-VENDOR', 'src/a.ts', 'v'), path: './src/a.ts' }] }, 'path is not a normalized POSIX path'],
    [{ schema_version: 2, entries: [{ ...entry('S2-DEP-VENDOR', 'src/a.ts', 'v  w') }] }, 'subject is not normalized'],
    [{ schema_version: 2, entries: [{ ...entries[0], count: 0 }] }, '/count must be >= 1'],
    [{ schema_version: 1, entries: [] }, '/schema_version must be 2'],
    [{ schema_version: 2, entries: [{ ...entries[0], rule_id: 'S2-DEP-VENDOR' }] }, '/rule_id is not an allowed property'],
  ];
  for (const [doc, needle] of bad) {
    const res = parseBaseline(JSON.stringify(doc));
    assert.ok(res.problems.some((p) => p.includes(needle)), `${needle}: ${res.problems.join(' | ')}`);
    assert.deepEqual(res.baseline.entries, []);
  }
  assert.ok(parseBaseline('{nope').problems[0]?.startsWith('is not JSON'));
});

test('approvals: shape, unique ids, ISO dates and an optional policy digest', () => {
  const a = { id: 'A-1', approver: 'approver-one', date: '2026-11-30', reason: 'agreed', adr: 'ADR-3' };
  assert.deepEqual(parseApprovals(JSON.stringify({ schema_version: 2, approvals: [a, { ...a, id: 'A-2', policy_digest: 'a'.repeat(64) }] })).problems, []);
  /** @type {Array<[unknown, string]>} */
  const bad = [
    [{ schema_version: 2, approvals: [a, a] }, 'approval A-1 duplicate id'],
    [{ schema_version: 2, approvals: [{ ...a, date: '2026-02-30' }] }, 'date must be YYYY-MM-DD'],
    [{ schema_version: 2, approvals: [{ ...a, policy_digest: 'xyz' }] }, '/policy_digest must match'],
    [{ schema_version: 2, approvals: [{ ...a, reason: ' ' }] }, '/reason must match'],
    [{ approvals: [] }, 'lacks required property "schema_version"'],
  ];
  for (const [doc, needle] of bad) {
    const res = parseApprovals(JSON.stringify(doc));
    assert.ok(res.problems.some((p) => p.includes(needle)), `${needle}: ${res.problems.join(' | ')}`);
    assert.deepEqual(res.approvals, []);
  }
});

test('approvals: an empty or missing adr is refused', () => {
  const a = { id: 'A-1', approver: 'approver-one', date: '2026-11-30', reason: 'agreed', adr: 'ADR-3' };
  const empty = parseApprovals(JSON.stringify({ schema_version: 2, approvals: [{ ...a, adr: '' }] }));
  assert.deepEqual(empty.approvals, []);
  assert.deepEqual(empty.problems, ['/approvals/0/adr must have at least 1 characters', '/approvals/0/adr must match \\S']);
  const { adr: _adr, ...withoutAdr } = a;
  const missing = parseApprovals(JSON.stringify({ schema_version: 2, approvals: [withoutAdr] }));
  assert.deepEqual(missing.approvals, []);
  assert.deepEqual(missing.problems, ['/approvals/0 lacks required property "adr"']);
});

test('isOverWideScope: wildcard-only scopes are too wide; a scope with a literal is not', () => {
  for (const scope of ['**/?*', '*?', '?*/**', '**', '*', './**']) assert.equal(isOverWideScope(scope), true, scope);
  for (const scope of ['src/?', 'a/*', '**/x.ts', 'src/**']) assert.equal(isOverWideScope(scope), false, scope);
});

test('baseline: backslash and absolute paths, control characters and an invalid guardrail id are refused; a good entry is kept', () => {
  const good = entry('S2-DEP-VENDOR', 'apps/a.ts', 'pg');
  /** @type {Array<[Record<string, unknown>, string]>} */
  const bad = [
    [{ ...good, path: 'apps\\a.ts' }, 'entry 0 (S2-DEP-VENDOR apps\\a.ts) path is not a normalized POSIX path'],
    [{ ...good, path: '/apps/a.ts' }, 'entry 0 (S2-DEP-VENDOR /apps/a.ts) absolute path not allowed: "/apps/a.ts"'],
    [{ ...good, subject: 'p\u0000g' }, 'entry 0 (S2-DEP-VENDOR apps/a.ts) subject contains a control character'],
    [{ ...good, path: 'a\u0000.ts' }, 'entry 0 (S2-DEP-VENDOR a\u0000.ts) control character in path: "a\\u0000.ts"'],
    [{ ...good, guardrail: 'bad id' }, '/entries/0/guardrail must match ^[A-Za-z0-9]+(-[A-Za-z0-9]+)+$'],
  ];
  for (const [e, problem] of bad) {
    const res = parseBaseline(JSON.stringify({ schema_version: 2, entries: [e] }));
    assert.ok(res.problems.includes(problem), `${problem}: ${res.problems.join(' | ')}`);
    assert.deepEqual(res.baseline.entries, []);
  }
  const res = parseBaseline(JSON.stringify({ schema_version: 2, entries: [good] }));
  assert.deepEqual(res.problems, []);
  assert.deepEqual(res.baseline.entries, [good]);
});

test('the required texts of an exception refuse an empty or blank value and name the field', () => {
  for (const field of ['id', 'reason', 'owner', 'adr', 'renews']) {
    for (const v of ['x', ' ', '\t', '', ' y ']) {
      const value = field === 'renews' && v === 'x' ? 'E-0' : v;
      const res = check([{ ...BASE, [field]: value }]);
      if (v.trim() === '') {
        assert.equal(res.exceptions.length, 0, `${field} ${JSON.stringify(value)}`);
        assert.ok(res.problems.length >= 1 && res.problems.every((p) => p.startsWith(`/exceptions/0/${field} must `)), `${field} ${JSON.stringify(value)}: ${res.problems.join(' | ')}`);
      } else {
        assert.deepEqual(res.problems, [], `${field} ${JSON.stringify(value)}`);
        assert.equal(res.exceptions.length, 1, `${field} ${JSON.stringify(value)}`);
      }
    }
  }
});
