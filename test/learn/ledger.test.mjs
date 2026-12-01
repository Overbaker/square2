import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { LEDGER_PATH, catcherLayers, replayPath } from '../../src/checks/builtin/ledger.mjs';
import { recall, recallLines, recallRows } from '../../src/learn/ledger.mjs';
import { replay } from '../../src/learn/replay.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { createRepo, decision } from '../support/model-fixture.mjs';
import { ENGINE_ID, TODAY, VIOLATION, cleanup } from '../support/learn-fixture.mjs';

after(cleanup);

const GATE = ENGINE_ID;
const SUITE = 'S2-UNIT-SUITE';
const PROSE = 'S2-PROSE-GUIDE';

/**
 * @param {string} id
 * @param {string} layer
 * @param {'test' | 'prose'} runner
 * @returns {Record<string, any>} an external guardrail in enforce
 */
function external(id, layer, runner) {
  return { id, kind: 'external', state: 'enforce', layer, class: 'invariant', level: 3, owner: 'team-core', law: `The ${runner} holds.`, proof: decision(id, 'tests-run'), check: { external: runner } };
}

/**
 * A repository with commits c0 (the model), c1 (a violation of the gate guardrail), c2 and c3, and
 * the replay report of the gate guardrail on c1, made by replay and tracked.
 * @param {(report: Record<string, any>, shas: { c0: string, c1: string, c2: string }) => Record<string, any>} [edit]
 */
async function ledgerRepo(edit) {
  const repo = createRepo((m) => { m.guardrails.push(external(SUITE, 'tests', 'test'), external(PROSE, 'author', 'prose')); });
  const c0 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/b.ts', VIOLATION);
  const c1 = repo.commit('defect');
  repo.put('src/b.ts', 'export const b = 1;\n');
  const c2 = repo.commit('fix');
  repo.put('docs/note.md', 'note\n');
  const c3 = repo.commit('later');
  const { results } = await replay({ root: repo.root, guardrail: GATE, commit: c1, today: TODAY });
  const report = /** @type {import('../../src/learn/replay.mjs').ReplayResult} */ (results[0]);
  repo.put(replayPath(GATE), edit ? `${JSON.stringify(edit(structuredClone(report.report), { c0, c1, c2 }), null, 2)}\n` : report.text);
  return { repo, c0, c1, c2, c3 };
}

/**
 * @param {{ put: (path: string, text: string) => void }} repo
 * @param {Array<Record<string, unknown>>} lines
 */
function writeLedger(repo, lines) {
  repo.put(LEDGER_PATH, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

/** @param {string} root */
async function recallOf(root) {
  return recall(root, await loadModel(root, { today: TODAY }));
}

test('scenario: Three gate defects, one proven catch', async () => {
  const { repo, c1, c2, c3 } = await ledgerRepo();
  writeLedger(repo, [
    { id: 1, introducing: c1, fix: c2, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'caught by the gate guardrail, with a replay' },
    { id: 2, introducing: c1, fix: c3, class: 'gate', caught_by: ['review'], correction: 'test', summary: 'caught by a review, not the gate' },
    { id: 3, introducing: c2, fix: c3, class: 'gate', caught_by: [], correction: 'none(found in production)', summary: 'escaped' },
  ]);
  const result = await recallOf(repo.root);
  assert.equal(result.valid, true, result.findings.map((f) => f.message).join('\n'));
  assert.deepEqual(result.rows[0], { layer: 'gate', caught: 1, total: 3, ids: [1] });
  assert.deepEqual(recallLines(result), ['gate: 1 of 3 (#1)', 'tests: 0 of 0', 'review: 0 of 0', 'human: 0 of 0']);
});

test('replay evidence is read: each wrong report is refused, the catch is not counted, and no counts are printed', async () => {
  /** @type {Array<[(r: any, s: { c0: string, c1: string, c2: string }) => any, string]>} */
  const variants = [
    [(r) => ({ ...r, commit: { ...r.commit, fires: false } }), `shows ${GATE} silent on`],
    [(r) => ({ ...r, parent: { ...r.parent, fires: true } }), `does not show ${GATE} silent on the parent`],
    [(r, s) => ({ ...r, parent: { ...r.parent, sha: s.c2 } }), 'names another parent than'],
    [(r) => ({ ...r, guardrail: SUITE }), `is no replay report of ${GATE}`],
    [(r, s) => ({ ...r, commit: { ...r.commit, sha: s.c2 } }), 'replays another commit than'],
  ];
  for (const [edit, expected] of variants) {
    const { repo, c1, c2 } = await ledgerRepo(edit);
    writeLedger(repo, [{ id: 1, introducing: c1, fix: c2, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'claimed catch' }]);
    const result = await recallOf(repo.root);
    assert.equal(result.valid, false, expected);
    assert.ok(result.findings.some((f) => f.message.startsWith(`defect 1: caught_by ${GATE} has no replay evidence`) && f.message.includes(expected)), `${expected}: ${result.findings.map((f) => f.message).join(' | ')}`);
    assert.deepEqual(result.rows[0], { layer: 'gate', caught: 0, total: 1, ids: [] });
    assert.deepEqual(recallLines(result), ['ledger: not valid']);
  }
});

test('a later catch of the guardrail earns recall from a second report below .square2/replay/<id>/', async () => {
  const { repo, c1, c2, c3 } = await ledgerRepo();
  repo.put('src/c.ts', VIOLATION);
  const c4 = repo.commit('second defect');
  repo.put('src/c.ts', 'export const c = 1;\n');
  const c5 = repo.commit('second fix');
  const { results } = await replay({ root: repo.root, guardrail: GATE, commit: c4, today: TODAY });
  repo.put(`.square2/replay/${GATE}/second.json`, /** @type {string} */ (results[0]?.text));
  writeLedger(repo, [
    { id: 1, introducing: c1, fix: c2, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'first' },
    { id: 2, introducing: c4, fix: c5, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'second' },
    { id: 3, introducing: c2, fix: c3, class: 'tests', caught_by: [SUITE], correction: 'test', summary: 'a test suite' },
    { id: 4, introducing: c2, fix: c3, class: 'human', caught_by: ['human'], correction: 'test', summary: 'a person' },
    { id: 5, introducing: c2, fix: c3, class: 'review', caught_by: ['human'], correction: 'test', summary: 'another layer' },
  ]);
  const result = await recallOf(repo.root);
  assert.deepEqual(recallLines(result), ['gate: 2 of 2 (#1, #2)', 'tests: 1 of 1 (#3)', 'review: 0 of 1', 'human: 1 of 1 (#4)']);
});

test('intent-to-add replay evidence earns no recall until its path has a staged blob', async () => {
  const { repo, c1, c2 } = await ledgerRepo();
  const path = replayPath(GATE);
  repo.git(['rm', '-q', '--cached', '--', path]);
  repo.git(['add', '-N', '--', path]);
  writeLedger(repo, [{ id: 1, introducing: c1, fix: c2, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'claimed catch' }]);
  const invalid = await recallOf(repo.root);
  assert.deepEqual(recallLines(invalid), ['ledger: not valid']);
  assert.ok(invalid.findings.some((f) => f.message.includes(`${path}, which is not tracked`)));
  repo.git(['add', '--', path]);
  assert.deepEqual(recallLines(await recallOf(repo.root))[0], 'gate: 1 of 1 (#1)');
});

test('a catcher of a layer that detects nothing, an unknown catcher and an unresolved fix make the ledger not valid', async () => {
  const { repo, c1, c2 } = await ledgerRepo();
  for (const line of [
    { id: 1, introducing: c1, fix: c2, class: 'tests', caught_by: [PROSE], correction: 'test', summary: 'claimed by prose' },
    { id: 1, introducing: c1, fix: c2, class: 'tests', caught_by: ['S2-NOPE-X'], correction: 'test', summary: 'unknown' },
    { id: 1, introducing: c1, fix: 'deadbeef', class: 'review', caught_by: ['review'], correction: 'test', summary: 'unresolved fix' },
  ]) {
    writeLedger(repo, [line]);
    const result = await recallOf(repo.root);
    assert.equal(result.valid, false, JSON.stringify(line));
    assert.deepEqual(recallLines(result), ['ledger: not valid']);
  }
  repo.git(['rm', '-q', '-f', '--', LEDGER_PATH]);
  assert.deepEqual(recallLines(await recallOf(repo.root)), ['ledger: not valid'], 'a missing ledger is not valid');
});

test('an empty ledger is valid: four rows of 0 of 0', async () => {
  const { repo } = await ledgerRepo();
  repo.put(LEDGER_PATH, '');
  assert.deepEqual(recallLines(await recallOf(repo.root)), ['gate: 0 of 0', 'tests: 0 of 0', 'review: 0 of 0', 'human: 0 of 0']);
});

test('recall is computed for each class over its own denominator, always one row for each class', () => {
  const layerOf = catcherLayers([{ id: 'RULE-A', layer: 'gate', kind: 'engine' }, { id: 'suite-b', layer: 'tests', kind: 'external' }, { id: 'bot-c', layer: 'review', kind: 'external' }]);
  const catchers = ['RULE-A', 'suite-b', 'bot-c', 'tests', 'review', 'human'];
  /** @type {Record<string, string>} */
  const own = { 'RULE-A': 'gate', 'suite-b': 'tests', 'bot-c': 'review', tests: 'tests', review: 'review', human: 'human' };
  const classes = /** @type {const} */ (['gate', 'tests', 'review', 'human']);
  fc.assert(
    fc.property(
      fc.array(fc.record({ class: fc.constantFrom(...classes), caught_by: fc.subarray(catchers), unproven: fc.boolean() }), { maxLength: 30 }),
      (drawn) => {
        const defects = drawn.map((d, i) => ({ id: i + 1, class: d.class, caught_by: d.caught_by }));
        const unproven = new Set(drawn.flatMap((d, i) => (d.unproven ? [`${i + 1}:RULE-A`] : [])));
        const reference = classes.map((layer) => {
          const mine = defects.filter((d) => d.class === layer);
          const caught = mine.filter((d) => d.caught_by.some((c) => own[c] === layer && !unproven.has(`${d.id}:${c}`)));
          return { layer, caught: caught.length, total: mine.length, ids: caught.map((d) => d.id) };
        });
        assert.deepEqual(recallRows(defects, layerOf, unproven), reference);
      },
    ),
    { numRuns: 200 },
  );
});

test('the ids of a recall row are sorted, whatever the order of the ledger', () => {
  const layerOf = catcherLayers([{ id: 'RULE-A', layer: 'gate', kind: 'engine' }]);
  const defects = [3, 1, 2].map((id) => ({ id, class: /** @type {const} */ ('gate'), caught_by: ['RULE-A'] }));
  assert.deepEqual(recallRows(defects, layerOf, new Set())[0]?.ids, [1, 2, 3]);
  assert.deepEqual(recallLines({ valid: true, findings: [], rows: recallRows(defects, layerOf, new Set()) })[0], 'gate: 3 of 3 (#1, #2, #3)');
});
