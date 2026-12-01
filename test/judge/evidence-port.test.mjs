import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import fc from 'fast-check';
import { addDays } from '../../src/base/clock.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { modelChanges } from '../../src/judge/ratchet.mjs';
import { ENGINE_ID, TODAY, cleanup, createRepo } from '../support/model-fixture.mjs';
import { approval, approvalsDoc, headOf, judge, keys, printedDigest, shown } from '../support/judge-fixture.mjs';
import { fullModel, ratchetModel } from '../support/judge-model.mjs';

after(cleanup);

/**
 * @param {string} subject
 * @param {number} [count]
 * @returns {Record<string, any>} a baseline entry of the engine guardrail
 */
function entry(subject, count = 1) {
  return { fingerprint: fingerprint(ENGINE_ID, 'src/app.ts', subject), guardrail: ENGINE_ID, path: 'src/app.ts', subject, count };
}

/**
 * @param {Array<Record<string, any>>} entries
 * @returns {Record<string, any>}
 */
function baselineDoc(entries) {
  return { schema_version: 2, entries: [...entries].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : 1)) };
}

const V = [entry('pg'), entry('ws'), entry('redis')];

/**
 * A repository whose base holds `before` as its baseline and whose HEAD holds `after`.
 * @param {Array<Record<string, any>> | null} before
 * @param {Array<Record<string, any>>} after
 */
function baselineChange(before, after) {
  const repo = createRepo((m) => { if (before) m.baseline = baselineDoc(before); });
  const base = headOf(repo);
  repo.write('baseline', baselineDoc(after));
  const head = repo.commit('the baseline changes');
  return { repo, base, head };
}

test('ratchet: silent growth fails', async () => {
  const { repo, base } = baselineChange(V.slice(0, 1), V);
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), V.slice(1).map((e) => `baseline.${e.fingerprint}`).sort());
});

test('ratchet: growth with an approval at the base passes; an approval only in the candidate or by someone not listed does not count', async () => {
  const { repo, base, head } = baselineChange([], V);
  const digest = /** @type {string} */ (printedDigest(await judge(repo, base)));
  repo.write('approvals', approvalsDoc([approval(digest)]));
  const selfApproved = repo.commit('the change approves itself');
  assert.equal((await judge(repo, base, { head: selfApproved })).exitCode, 1);
  repo.git(['checkout', '-q', '-b', 'approved', base]);
  repo.write('approvals', approvalsDoc([approval(digest)]));
  const approvedBase = repo.commit('approve at the base');
  assert.equal((await judge(repo, approvedBase, { head })).exitCode, 0);
  repo.git(['checkout', '-q', '-b', 'unlisted', base]);
  repo.write('approvals', approvalsDoc([approval(digest, { approver: 'someone-else' })]));
  const unlistedBase = repo.commit('an approval by someone not in approvers');
  assert.equal((await judge(repo, unlistedBase, { head })).exitCode, 1);
});

test('ratchet: swapping one entry for another counts as growth', async () => {
  const { repo, base } = baselineChange(V.slice(0, 1), V.slice(2));
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), [`baseline.${V[2]?.fingerprint}`]);
});

test('ratchet: shrinking is ok, also a lower count', async () => {
  const { repo, base } = baselineChange([...V.slice(0, 2), entry('redis', 3)], [entry('pg'), entry('redis', 2)]);
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 0, shown(result));
});

test('ratchet: an absent baseline at the base is an empty baseline, not a skip', async () => {
  const { repo, base } = baselineChange(null, V.slice(0, 1));
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), [`baseline.${V[0]?.fingerprint}`]);
});

test('ratchet: a base without a previous commit is [S2-HISTORY], as every base that does not resolve', async () => {
  const { repo } = baselineChange([], V);
  for (const base of ['0'.repeat(40), 'f'.repeat(40), 'no-such-branch', '--exec=x']) {
    const result = await judge(repo, base);
    assert.equal(result.exitCode, 2, `${base}: ${shown(result)}`);
    assert.match(result.stderr, /^\[S2-HISTORY\] /m);
  }
});

test('ratchet: unreadable evidence at the base is [S2-MODEL], exit 2, not an empty file', async () => {
  for (const [file, text] of [['.square2/baseline.json', '{not json\n'], ['.square2/approvals.json', '{\n  "approvals": [\n    "x",\n    "y"\n  ]\n}\n']]) {
    const repo = createRepo();
    repo.put(file, text);
    const base = repo.commit('unreadable evidence');
    repo.write('baseline', baselineDoc(V));
    repo.write('approvals', approvalsDoc([]));
    repo.commit('repair and grow');
    const result = await judge(repo, base);
    assert.equal(result.exitCode, 2, `${file}: ${shown(result)}`);
    assert.match(result.stderr, new RegExp(`^\\[S2-MODEL\\] ${file.replace(/\./g, '\\.')} `, 'm'));
  }
});

test('--base: silent baseline growth and a later exception expiry fail; an approval at the base makes them pass', async () => {
  const exception = { id: 'E-0001', guardrail: ENGINE_ID, scope: 'src/legacy/**', reason: 'legacy code', owner: 'team-core', adr: 'ADR-1', created_at: addDays(TODAY, -10), expires_at: addDays(TODAY, 30) };
  const repo = createRepo((m) => {
    m.baseline = baselineDoc(V.slice(0, 1));
    m.exceptions = { schema_version: 2, exceptions: [exception] };
  });
  const base = headOf(repo);
  repo.write('baseline', baselineDoc(V.slice(0, 2)));
  const grew = repo.commit('grow');
  const grown = await judge(repo, base, { head: grew });
  assert.equal(grown.exitCode, 1, shown(grown));
  assert.deepEqual(keys(grown), [`baseline.${V[1]?.fingerprint}`]);

  repo.write('exceptions', { schema_version: 2, exceptions: [{ ...exception, expires_at: addDays(TODAY, 35) }] });
  const later = repo.commit('a later expiry');
  const mutated = await judge(repo, base, { head: later });
  assert.equal(mutated.exitCode, 1, shown(mutated));
  assert.deepEqual(keys(mutated), [`baseline.${V[1]?.fingerprint}`, 'exceptions.E-0001']);

  repo.write('exceptions', { schema_version: 2, exceptions: [{ ...exception, expires_at: addDays(TODAY, 20) }] });
  const earlier = repo.commit('an earlier expiry');
  assert.deepEqual(keys(await judge(repo, base, { head: earlier })), [`baseline.${V[1]?.fingerprint}`]);

  const digest = /** @type {string} */ (printedDigest(mutated));
  repo.git(['checkout', '-q', '-b', 'approved', base]);
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A-0002' })]));
  const approvedBase = repo.commit('approve the growth and the later expiry');
  const approved = await judge(repo, approvedBase, { head: later });
  assert.equal(approved.exitCode, 0, shown(approved));
});

test('--root below the git top level reads the model at the top of both trees', async () => {
  const { repo, base } = baselineChange(V.slice(0, 1), V);
  repo.put('pkg/a.ts', 'export const a = 1;\n');
  repo.commit('a package directory');
  const top = await judge(repo, base);
  const below = await judge({ ...repo, root: join(repo.root, 'pkg') }, base);
  assert.equal(below.exitCode, 1, shown(below));
  assert.equal(below.stdout, top.stdout);
});

const SUBJECTS = ['a', 'b', 'c', 'd'];
const SCOPES = ['src/legacy/old/**', 'src/legacy/**', 'src/**'];

test('P4 mutated: the ratchet reports exactly the grown baseline entries and the new, wider or longer-lived exceptions', () => {
  const counts = fc.array(fc.integer({ min: 0, max: 3 }), { minLength: SUBJECTS.length, maxLength: SUBJECTS.length });
  const slot = fc.record({ inBase: fc.boolean(), inCandidate: fc.boolean(), baseScope: fc.integer({ min: 0, max: 2 }), scopeStep: fc.integer({ min: -1, max: 1 }), days: fc.integer({ min: -3, max: 3 }) });
  fc.assert(fc.property(counts, counts, fc.array(slot, { maxLength: 4 }), (before, after_, slots) => {
    /** @param {number[]} c */
    const entries = (c) => SUBJECTS.flatMap((s, i) => ((c[i] ?? 0) > 0 ? [entry(s, c[i])] : []));
    /** @param {number} i @param {number} scope @param {number} days */
    const exception = (i, scope, days) => ({ id: `E-${i}`, guardrail: ENGINE_ID, scope: /** @type {string} */ (SCOPES[scope]), reason: 'r', owner: 'o', adr: 'a', created_at: addDays(TODAY, -5), expires_at: addDays(TODAY, 10 + days) });
    const baseExceptions = slots.flatMap((s, i) => (s.inBase ? [exception(i, s.baseScope, 0)] : []));
    const candidateExceptions = slots.flatMap((s, i) => (s.inCandidate ? [exception(i, Math.min(2, Math.max(0, s.baseScope + s.scopeStep)), s.days)] : []));
    const model = ratchetModel(fullModel());
    const base = { ...model, evidence: { baseline: { entries: entries(before) }, exceptions: baseExceptions } };
    const candidate = { ...model, evidence: { baseline: { entries: entries(after_) }, exceptions: candidateExceptions } };
    const expected = [
      ...SUBJECTS.flatMap((s, i) => ((after_[i] ?? 0) > (before[i] ?? 0) ? [`baseline.${entry(s).fingerprint}`] : [])),
      ...slots.flatMap((s, i) => {
        if (!s.inCandidate) return [];
        const scope = Math.min(2, Math.max(0, s.baseScope + s.scopeStep));
        return !s.inBase || scope > s.baseScope || s.days > 0 ? [`exceptions.E-${i}`] : [];
      }),
    ].sort();
    assert.deepEqual(modelChanges(base, candidate).map((c) => c[0]), expected);
  }), { numRuns: 300 });
});
