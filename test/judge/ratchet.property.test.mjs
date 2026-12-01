import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import fc from 'fast-check';
import { modelChanges } from '../../src/judge/ratchet.mjs';
import { ENGINE_ID } from '../support/model-fixture.mjs';
import { ABSENT, EDITS, getAt, markedSites, reformatted, reworded, setAt } from '../support/judge-marks.mjs';
import { COMMAND_ID, SECOND_ENGINE_ID, fullModel, ratchetModel, specDiagnostics } from '../support/judge-model.mjs';

/** @typedef {import('../support/model-fixture.mjs').ModelSpec} ModelSpec */

const RUNS = 150;

/** Random valid models: the full model with random lists, limits, states and optional parts. */
const models = fc.record({
  approvers: fc.subarray(['approver-one', 'approver-two', 'approver-three'], { minLength: 1 }),
  protected: fc.subarray(['scripts/**', 'tools/kit/**', 'docs/*.md', '.github/**'], { minLength: 1 }),
  generated: fc.subarray(['out/**', 'dist/**', 'gen/**/*.ts']),
  ttl: fc.integer({ min: 1, max: 365 }),
  lines: fc.integer({ min: 1, max: 50 }),
  secondState: fc.constantFrom('proposed', 'observe', 'enforce', 'demoted', 'retired'),
  commandState: fc.constantFrom('proposed', 'demoted', 'retired'),
  status: fc.constantFrom('active', 'planned'),
  inputs: fc.constantFrom('out', 'checkout'),
  strict: fc.boolean(),
  architecture: fc.boolean(),
  review: fc.boolean(),
  moved: fc.subarray([SECOND_ENGINE_ID, COMMAND_ID]),
}).map((r) => {
  const m = fullModel();
  Object.assign(m.policy, { approvers: r.approvers, protected: r.protected, generated: r.generated, max_exception_ttl_days: r.ttl });
  for (const g of m.guardrails) {
    if (g.id === SECOND_ENGINE_ID) g.state = r.secondState;
    if (g.id === COMMAND_ID) g.state = r.commandState;
  }
  const arch = /** @type {Record<string, any>} */ (m.architecture);
  arch.generated_marker.lines = r.lines;
  arch.journeys.status = r.status;
  arch.registries[1].inputs = r.inputs;
  arch.reserved[0].strict = r.strict;
  if (!r.architecture) m.architecture = null;
  if (!r.review) m.review = null;
  m.generated = m.guardrails.filter((g) => r.moved.includes(g.id));
  m.guardrails = m.guardrails.filter((g) => !r.moved.includes(g.id));
  if (m.generated.length === 0) m.generated = null;
  return m;
});

/**
 * Every edit of a mark that applies to the value the model holds at its place.
 * @param {Record<string, any>} model
 * @returns {Array<{ path: Array<string | number>, mark: string, direction: 'weaken' | 'tighten' | 'reword', after: unknown }>}
 */
function editsOf(model) {
  /** @type {Array<{ path: Array<string | number>, mark: string, direction: 'weaken' | 'tighten' | 'reword', after: unknown }>} */
  const out = [];
  for (const site of markedSites(model)) {
    const value = getAt(model, site.path);
    for (const direction of /** @type {const} */ (['weaken', 'tighten'])) {
      const e = EDITS[site.mark]?.[direction];
      if (!e || site.mark === 'added-obligation' && direction === 'tighten') continue;
      const seed = e.seed(value);
      if (seed === ABSENT || !isDeepStrictEqual(seed, value)) continue;
      out.push({ path: site.path, mark: site.mark, direction, after: e.edit(value) });
    }
    if (site.mark === 'description') out.push({ path: site.path, mark: site.mark, direction: 'reword', after: reworded(value) });
  }
  return out;
}

test('P6 every weakening edit gives a change; a tightening, a description-only and a format-only edit give none', () => {
  fc.assert(fc.property(models, fc.nat(), fc.constantFrom('weaken', 'tighten', 'reword', 'format'), (spec, pick, kind) => {
    assert.deepEqual(specDiagnostics(spec), [], 'the generator makes valid models');
    const model = ratchetModel(spec);
    if (kind === 'format') {
      assert.deepEqual(modelChanges(model, /** @type {any} */ (reformatted(model))), []);
      return;
    }
    const edits = editsOf(model).filter((e) => e.direction === kind);
    if (edits.length === 0) return;
    const edit = /** @type {(typeof edits)[number]} */ (edits[pick % edits.length]);
    const changes = modelChanges(model, setAt(model, edit.path, edit.after));
    const where = `${kind} ${edit.mark} at ${edit.path.join('.')}`;
    if (kind === 'weaken') assert.ok(changes.length > 0, where);
    else assert.deepEqual(changes, [], where);
  }), { numRuns: RUNS });
});

test('P6 every kind of edit is reachable from the random models', () => {
  const kinds = new Set();
  fc.assert(fc.property(models, (spec) => {
    for (const e of editsOf(ratchetModel(spec))) kinds.add(`${e.mark} ${e.direction}`);
  }), { numRuns: 40 });
  for (const [mark, e] of Object.entries(EDITS)) {
    if (e.weaken) assert.ok(kinds.has(`${mark} weaken`), `${mark} weaken`);
    if (e.tighten && mark !== 'added-obligation') assert.ok(kinds.has(`${mark} tighten`), `${mark} tighten`);
  }
});

test('P6 the guardrails file a record sits in does not count', () => {
  fc.assert(fc.property(models, (spec) => {
    const moved = structuredClone(spec);
    moved.generated = [...(moved.generated ?? []), ...moved.guardrails.filter((g) => g.id !== ENGINE_ID)];
    moved.guardrails = moved.guardrails.filter((g) => g.id === ENGINE_ID);
    assert.deepEqual(modelChanges(ratchetModel(spec), ratchetModel(moved)), []);
  }), { numRuns: 40 });
});
