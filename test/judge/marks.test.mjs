import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATES, STATE_RANK } from '../../src/model/guardrails.mjs';
import { MARKS, modelChanges } from '../../src/judge/ratchet.mjs';
import { ENGINE_ID } from '../support/model-fixture.mjs';
import { ABSENT, EDITS, editPair, getAt, markPointers, markedSites, reformatted, reworded, setAt } from '../support/judge-marks.mjs';
import { fullModel, ratchetModel, specDiagnostics } from '../support/judge-model.mjs';

/** Marked places of the schema file that are not part of the model as the ratchet reads it. */
const OUTSIDE_THE_MODEL = new Set(['#/$defs/guardrails/properties/$schema']);

const model = ratchetModel(fullModel());
const sites = markedSites(/** @type {any} */ (model));

/**
 * @param {unknown} before
 * @param {unknown} after
 * @returns {string[]}
 */
function changedKeys(before, after) {
  return modelChanges(/** @type {any} */ (before), /** @type {any} */ (after)).map((c) => c[0]);
}

test('the full model is valid, so every edit starts from a model the judge accepts', () => {
  assert.deepEqual(specDiagnostics(fullModel()), []);
});

test('every mark that the schema uses is known to the ratchet and has its edits', () => {
  const used = new Set(markPointers().values());
  for (const mark of used) {
    assert.ok(MARKS.includes(mark), `the ratchet does not know the mark ${mark}`);
    assert.ok(Object.hasOwn(EDITS, mark), `no edit case for the mark ${mark}`);
  }
  assert.deepEqual([...used].sort(), [...MARKS].sort());
});

test('every marked field of the schema has a place in the full model, so a new marked field without a case fails', () => {
  const visited = new Set(sites.map((s) => s.pointer));
  const missing = [...markPointers().keys()].filter((p) => !visited.has(p) && !OUTSIDE_THE_MODEL.has(p));
  assert.deepEqual(missing, []);
});

test('only these directions do not exist: a description has no weaker one; an ordered list, a fixed map and fixed records have no stronger one', () => {
  const none = Object.entries(EDITS).flatMap(([mark, e]) => [e.weaken === null ? `${mark} weaken` : null, e.tighten === null ? `${mark} tighten` : null]).filter((x) => x !== null).sort();
  assert.deepEqual(none, ['description weaken', 'fixed-map tighten', 'fixed-records tighten', 'ordered tighten']);
});

for (const mark of MARKS) {
  test(`mark ${mark}: a weakening edit is a change and a tightening edit is none, at every place it is written`, () => {
    const at = sites.filter((s) => s.mark === mark);
    assert.ok(at.length > 0, `the full model has no place with the mark ${mark}`);
    for (const site of at) {
      const value = getAt(model, site.path);
      const where = `${site.path.join('.')} (${site.pointer})`;
      const weaker = editPair(mark, 'weaken', value);
      if (weaker) {
        const keys = changedKeys(setAt(model, site.path, weaker[0]), setAt(model, site.path, weaker[1]));
        assert.ok(keys.length > 0, `weakening ${where} gave no change`);
      }
      const stronger = editPair(mark, 'tighten', value);
      if (stronger) {
        assert.deepEqual(changedKeys(setAt(model, site.path, stronger[0]), setAt(model, site.path, stronger[1])), [], `tightening ${where}`);
      }
      if (mark === 'description') assert.deepEqual(changedKeys(model, setAt(model, site.path, reworded(value))), [], `rewording ${where}`);
    }
  });
}

test('records of a fixed list may change their free text', () => {
  const zones = sites.filter((s) => s.mark === 'fixed-records');
  for (const site of zones) {
    const why = [...site.path, 0, 'why'];
    assert.deepEqual(changedKeys(model, setAt(model, why, reworded(getAt(model, why)))), []);
  }
});

test('$schema, schema_version and the order of keys and records never count', () => {
  let next = /** @type {any} */ (reformatted(model));
  for (const part of ['policy', 'architecture', 'review']) {
    next = setAt(next, [part, '$schema'], 'https://example.invalid/other.json');
    next = setAt(next, [part, 'schema_version'], 2);
  }
  assert.deepEqual(changedKeys(model, next), []);
  assert.deepEqual(changedKeys(model, setAt(model, ['policy', '$schema'], ABSENT)), []);
});

test('a guardrail state may only rise by its rank', () => {
  const index = model.guardrails.findIndex((g) => g.id === ENGINE_ID);
  for (const from of STATES) {
    for (const to of STATES) {
      const keys = changedKeys(setAt(model, ['guardrails', index, 'state'], from), setAt(model, ['guardrails', index, 'state'], to));
      assert.deepEqual(keys, STATE_RANK[to] < STATE_RANK[from] ? [`guardrails.${ENGINE_ID}.state`] : [], `${from} to ${to}`);
    }
  }
});

test('a first proof is free; a changed or removed proof is a change; null counts as no proof', () => {
  const index = model.guardrails.findIndex((g) => g.id === ENGINE_ID);
  const proof = model.guardrails[index]?.proof;
  const other = { kind: 'failure', commit: '1234567', replay: '.square2/replay/S2-NO-VENDOR.json' };
  /** @param {unknown} a @param {unknown} b */
  const keys = (a, b) => changedKeys(setAt(model, ['guardrails', index, 'proof'], a), setAt(model, ['guardrails', index, 'proof'], b));
  assert.deepEqual(keys(null, proof), []);
  assert.deepEqual(keys(ABSENT, proof), []);
  assert.deepEqual(keys(ABSENT, null), []);
  assert.deepEqual(keys(proof, other), [`guardrails.${ENGINE_ID}.proof`]);
  assert.deepEqual(keys(proof, null), [`guardrails.${ENGINE_ID}.proof`]);
  assert.deepEqual(keys(proof, ABSENT), [`guardrails.${ENGINE_ID}.proof`]);
});

test('require_reason: any change is a change', () => {
  const index = model.guardrails.findIndex((g) => g.id === ENGINE_ID);
  /** @param {unknown} a @param {unknown} b */
  const keys = (a, b) => changedKeys(setAt(model, ['guardrails', index, 'require_reason'], a), setAt(model, ['guardrails', index, 'require_reason'], b));
  for (const [a, b] of [[true, false], [false, true], [ABSENT, true], [true, ABSENT], [ABSENT, false]]) {
    assert.deepEqual(keys(a, b), [`guardrails.${ENGINE_ID}.require_reason`], `${String(a)} to ${String(b)}`);
  }
});

test('approval_source: any change is a change, in both directions and to or from no field', () => {
  /** @param {unknown} a @param {unknown} b */
  const keys = (a, b) => changedKeys(setAt(model, ['policy', 'approval_source'], a), setAt(model, ['policy', 'approval_source'], b));
  for (const [a, b] of [['base', 'candidate'], ['candidate', 'base'], [ABSENT, 'candidate'], ['candidate', ABSENT], [ABSENT, 'base'], ['base', ABSENT]]) {
    assert.deepEqual(keys(a, b), ['policy.approval_source'], `${String(a)} to ${String(b)}`);
  }
  assert.deepEqual(keys('candidate', 'candidate'), []);
});

test('removing a guardrail is a change and adding one is free; kind, layer, class, level and check need an approval', () => {
  const index = model.guardrails.findIndex((g) => g.id === ENGINE_ID);
  assert.deepEqual(changedKeys(model, setAt(model, ['guardrails', index], ABSENT)), [`guardrails.${ENGINE_ID}`]);
  assert.deepEqual(changedKeys(setAt(model, ['guardrails', index], ABSENT), model), []);
  for (const [field, value] of /** @type {Array<[string, unknown]>} */ ([['kind', 'external'], ['layer', 'tests'], ['class', 'crutch'], ['level', 4], ['check', { engine: 'eslint' }]])) {
    assert.ok(changedKeys(model, setAt(model, ['guardrails', index, field], value)).some((k) => k.startsWith(`guardrails.${ENGINE_ID}.${field}`)), field);
  }
  assert.deepEqual(changedKeys(model, setAt(model, ['guardrails', index, 'check', 'options', 'pattern'], 'other')), [`guardrails.${ENGINE_ID}.check.options.pattern`]);
});

test('a record that names its own properties beside a $ref keeps the marks of the referenced record', () => {
  const why = ['architecture', 'edges', 'forbid', 0, 'why'];
  assert.deepEqual(changedKeys(model, setAt(model, why, 'reworded')), []);
  const decided = ['architecture', 'edges', 'forbid', 0, 'failure_commit'];
  assert.deepEqual(changedKeys(model, setAt(model, decided, '7654321')), []);
  assert.deepEqual(changedKeys(model, setAt(model, ['architecture', 'edges', 'forbid', 0], ABSENT)), [`architecture.edges.forbid.${ENGINE_ID}`]);
});

/**
 * @param {Record<string, any>} entry
 * @returns {unknown}
 */
function withBaseline(entry) {
  return { ...model, evidence: { ...model.evidence, baseline: { entries: [entry] } } };
}

test('evidence may only shrink: the baseline', () => {
  const entry = { fingerprint: 'a'.repeat(64), guardrail: ENGINE_ID, path: 'src/app.ts', subject: 'vendor', count: 2 };
  const key = `baseline.${entry.fingerprint}`;
  assert.deepEqual(changedKeys(model, withBaseline(entry)), [key]);
  assert.deepEqual(changedKeys(withBaseline(entry), withBaseline({ ...entry, count: 3 })), [key]);
  assert.deepEqual(changedKeys(withBaseline(entry), withBaseline({ ...entry, count: 1 })), []);
  assert.deepEqual(changedKeys(withBaseline(entry), model), []);
});

/**
 * @param {Array<Record<string, any>>} exceptions
 * @returns {unknown}
 */
function withExceptions(exceptions) {
  return { ...model, evidence: { ...model.evidence, exceptions } };
}

test('evidence may only shrink: the exceptions; approvals are free', () => {
  const x = { id: 'X-1', guardrail: ENGINE_ID, scope: 'src/legacy/**', reason: 'r', owner: 'o', adr: 'a', created_at: '2026-11-01', expires_at: '2026-12-01' };
  const key = 'exceptions.X-1';
  const base = withExceptions([x]);
  assert.deepEqual(changedKeys(model, base), [key]);
  assert.deepEqual(changedKeys(base, model), []);
  assert.deepEqual(changedKeys(base, withExceptions([{ ...x, scope: 'src/**' }])), [key]);
  assert.deepEqual(changedKeys(base, withExceptions([{ ...x, scope: 'src/legacy/old/**' }])), []);
  assert.deepEqual(changedKeys(base, withExceptions([{ ...x, expires_at: '2026-12-02' }])), [key]);
  assert.deepEqual(changedKeys(base, withExceptions([{ ...x, expires_at: '2026-11-20' }])), []);
  assert.deepEqual(changedKeys(base, withExceptions([{ ...x, reason: 'another reason' }])), []);
  assert.deepEqual(changedKeys(base, withExceptions([{ ...x, guardrail: 'S2-OTHER' }])), [key]);
  assert.deepEqual(changedKeys(withExceptions([{ ...x, fingerprint: 'b'.repeat(64) }]), base), [key]);
  assert.deepEqual(changedKeys(base, withExceptions([{ ...x, fingerprint: 'b'.repeat(64) }])), []);
  const approvals = { ...model, evidence: { ...model.evidence, approvals: [{ id: 'A-1' }] } };
  assert.deepEqual(changedKeys(model, approvals), []);
});

test('policy: a new approver, a narrower protected list, a removed watched value, a higher exception limit, a wider generated or anchors list, branch, engines and vendored_path', () => {
  /** @param {string} field @param {unknown} value */
  const keys = (field, value) => changedKeys(model, setAt(model, ['policy', field], value));
  assert.deepEqual(keys('approvers', [...model.policy.approvers, 'approver-new']), ['policy.approvers']);
  assert.deepEqual(keys('approvers', model.policy.approvers.slice(1)), []);
  assert.deepEqual(keys('protected', model.policy.protected.slice(1)), ['policy.protected']);
  assert.deepEqual(keys('watched', []), ['policy.watched']);
  assert.deepEqual(keys('max_exception_ttl_days', 91), ['policy.max_exception_ttl_days']);
  assert.deepEqual(keys('max_exception_ttl_days', 30), []);
  assert.deepEqual(keys('generated', [...model.policy.generated, 'dist/**']), ['policy.generated']);
  assert.deepEqual(keys('anchors', [...model.policy.anchors, 'README.md']), ['policy.anchors']);
  assert.deepEqual(keys('branch', 'trunk'), ['policy.branch']);
  assert.deepEqual(keys('vendored_path', 'tools/square2'), ['policy.vendored_path']);
  assert.deepEqual(keys('engines', {}), ['policy.engines.eslint']);
  assert.deepEqual(keys('commands', { check: 'npm run check', generate: 'npm run generate' }), []);
});
