import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { check as ledger, LEDGER_PATH, catcherLayers, replayPath, validateLedger } from '../../src/checks/builtin/ledger.mjs';
import { decision, git as fixtureGit, modelTexts, tempDir } from '../support/model-fixture.mjs';
import { assertShape, cleanup, contextFor, evidenceRepo, toolErrorOf, withoutWrites } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-LEDGER';
const GATE = 'S2-NO-VENDOR';
const PROSE = 'S2-PROSE-GUIDE';

/** @returns {Record<string, any>} an external guardrail of the layer author */
function prose() {
  return { id: PROSE, kind: 'external', state: 'enforce', layer: 'author', class: 'crutch', level: 4, owner: 'team-core', law: 'The guide says how to write code.', proof: decision(PROSE, 'tests-run'), check: { external: 'prose' } };
}

/**
 * @param {Record<string, any>} report
 * @returns {string} a replay report in canonical form
 */
function reportText(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

/**
 * A repository with commits c0 (the model), c1, c2 and c3. The engine guardrail S2-NO-VENDOR (a
 * gate guardrail) has a tracked replay report that fires on c1 and not on c0.
 * @param {(report: Record<string, any>, shas: { c0: string, c1: string, c2: string }) => unknown} [edit] changes the report
 */
function ledgerRepo(edit = (r) => r) {
  const repo = evidenceRepo((m) => { m.guardrails.push(prose()); });
  const c0 = repo.git(['rev-parse', 'HEAD']);
  /** @type {string[]} */
  const shas = [];
  for (const n of [1, 2, 3]) {
    repo.put(`docs/note-${n}.md`, `note ${n}\n`);
    shas.push(repo.commit(`commit ${n}`));
  }
  const [c1 = '', c2 = '', c3 = ''] = shas;
  const edited = edit({ schema_version: 2, guardrail: GATE, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } }, { c0, c1, c2 });
  repo.put(replayPath(GATE), typeof edited === 'string' ? edited : reportText(/** @type {any} */ (edited)));
  return { repo, c0, c1, c2, c3, short: shas.map((s) => s.slice(0, 12)) };
}

/**
 * @param {{ put: (path: string, text: string) => void }} repo
 * @param {Array<Record<string, unknown> | string>} lines
 */
function writeLedger(repo, lines) {
  repo.put(LEDGER_PATH, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
}

/**
 * @param {{ root: string }} repo
 * @param {readonly string[]} [ids]
 */
async function run(repo, ids = [ID]) {
  const ctx = await contextFor(repo, ids);
  const res = await withoutWrites(repo.root, () => ledger.check(ctx));
  assertShape(res.findings, ID);
  assert.deepEqual(res.unknown, []);
  for (const f of res.findings) assert.equal(f.path, LEDGER_PATH);
  return res.findings;
}

/**
 * @param {import('../../src/checks/index.mjs').RawFinding[]} findings
 * @returns {string[]} `[ID] path:line message`
 */
function located(findings) {
  return findings.map((f) => `[${f.guardrail}] ${f.path}${f.line ? `:${f.line}` : ''} ${f.message}`);
}

/** @param {{ root: string }} repo */
async function state(repo) {
  const ctx = await contextFor(repo, [ID]);
  return validateLedger(repo.root, ctx.model);
}

test('a valid ledger has no finding; a gate catch backed by its replay counts', async () => {
  const { repo, short } = ledgerRepo();
  const [a, b, c] = short;
  writeLedger(repo, [
    { id: 1, introducing: a, fix: b, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'caught by the gate guardrail, with a replay' },
    { id: 2, introducing: a, fix: c, class: 'gate', caught_by: ['review'], correction: 'test', summary: 'caught by a review, not the gate' },
    { id: 3, introducing: b, fix: c, class: 'gate', caught_by: [], correction: 'none(found in production)', summary: 'escaped' },
  ]);
  assert.deepEqual(await run(repo), []);
  const { defects, findings, unproven } = await state(repo);
  assert.deepEqual(defects.map((d) => [d.id, d.line]), [[1, 1], [2, 2], [3, 3]]);
  assert.deepEqual(findings, []);
  assert.deepEqual([...unproven], []);
});

test('replay evidence is read: each wrong report is refused, and the catch is not counted', async () => {
  /** @type {Array<[(r: any, s: { c0: string, c1: string, c2: string }) => unknown, string]>} */
  const variants = [
    [(r) => ({ ...r, commit: { ...r.commit, fires: false } }), `shows ${GATE} silent on`],
    [(r) => ({ ...r, parent: { ...r.parent, fires: true } }), `does not show ${GATE} silent on the parent`],
    [(r, s) => ({ ...r, parent: { ...r.parent, sha: s.c2 } }), 'names another parent than'],
    [(r) => ({ ...r, guardrail: 'S2-TESTS-RUN' }), `is no replay report of ${GATE}`],
    [(r, s) => ({ ...r, commit: { ...r.commit, sha: s.c2 } }), 'replays another commit than'],
    [(r) => JSON.stringify(r), 'is not in canonical form'],
  ];
  for (const [edit, expected] of variants) {
    const { repo, short } = ledgerRepo(edit);
    writeLedger(repo, [{ id: 1, introducing: short[0], fix: short[1], class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'claimed catch' }]);
    const findings = await run(repo);
    assert.equal(findings.length, 1, expected);
    const [f] = findings;
    assert.equal(f?.line, 1);
    assert.equal(f?.subject, `defect 1: caught_by ${GATE} has no replay evidence`);
    assert.ok(f?.message?.startsWith(`defect 1: caught_by ${GATE} has no replay evidence (replay ${replayPath(GATE)} `) && f.message.includes(expected), `${expected}: ${f?.message}`);
    assert.deepEqual([...(await state(repo)).unproven], [`1:${GATE}`]);
  }
});

test('scenario: Catch without a replay', async () => {
  const { repo, short } = ledgerRepo();
  writeLedger(repo, [{ id: 1, introducing: short[0], fix: short[1], class: 'gate', caught_by: ['ARCH-UNIT'], correction: 'rule', summary: 'a built-in check without a replay' }]);
  assert.deepEqual(located(await run(repo)), [
    `[ARCH-LEDGER] ${LEDGER_PATH}:1 defect 1: caught_by ARCH-UNIT has no replay evidence (replay names ${replayPath('ARCH-UNIT')}, which is not tracked)`,
  ]);
  assert.deepEqual([...(await state(repo)).unproven], ['1:ARCH-UNIT']);
});

test('intent-to-add replay evidence earns nothing until its path has a staged blob', async () => {
  const { repo, short } = ledgerRepo();
  const path = replayPath(GATE);
  const replay = readFileSync(join(repo.root, path));
  repo.git(['rm', '-q', '--cached', '--', path]);
  repo.git(['add', '-N', '--', path]);
  writeLedger(repo, [{ id: 1, introducing: short[0], fix: short[1], class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'claimed catch' }]);
  assert.ok((await run(repo)).some((f) => f.message?.includes(`${path}, which is not tracked`)));
  repo.put(path, '');
  writeFileSync(join(repo.root, path), replay);
  repo.git(['add', '--', path]);
  assert.deepEqual(await run(repo), []);
});

test('evidence must be tracked: an untracked replay report does not count', async () => {
  const { repo, short } = ledgerRepo();
  repo.git(['rm', '-q', '--cached', '--', replayPath(GATE)]);
  writeLedger(repo, [{ id: 1, introducing: short[0], fix: short[1], class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'untracked evidence' }]);
  const findings = await run(repo);
  assert.ok(findings.some((f) => f.message?.includes(`replay names ${replayPath(GATE)}, which is not tracked`)), located(findings).join('\n'));
});

test('a catcher of a layer that detects nothing is refused; a catcher of layer tests needs no replay', async () => {
  const { repo, short } = ledgerRepo();
  writeLedger(repo, [
    { id: 1, introducing: short[0], fix: short[1], class: 'tests', caught_by: [PROSE], correction: 'test', summary: 'claimed by prose' },
    { id: 2, introducing: short[0], fix: short[1], class: 'tests', caught_by: ['S2-TESTS-RUN', 'tests'], correction: 'test', summary: 'caught by the tests' },
  ]);
  const findings = await run(repo);
  assert.deepEqual(located(findings), [`[ARCH-LEDGER] ${LEDGER_PATH}:1 defect 1: caught_by ${PROSE} is a guardrail of layer author, which detects nothing`]);
  assert.equal(findings[0]?.subject, `defect 1: caught_by ${PROSE} detects nothing`);
  assert.deepEqual([...(await state(repo)).unproven], [`1:${PROSE}`]);
});

test('catchers: guardrails by their layer, kind engine and builtin as gate, and the bare layers', () => {
  const layers = catcherLayers([
    { id: 'S2-A-B', kind: 'engine', layer: 'tests' },
    { id: 'ARCH-UNIT', kind: 'builtin', layer: 'tests' },
    { id: 'S2-C-D', kind: 'external', layer: 'review' },
    { id: 'S2-E-F', kind: 'external', layer: 'author' },
  ]);
  assert.deepEqual([...layers.entries()].sort(), [
    ['ARCH-UNIT', 'gate'], ['S2-A-B', 'gate'], ['S2-C-D', 'review'], ['S2-E-F', 'author'], ['human', 'human'], ['review', 'review'], ['tests', 'tests'],
  ]);
  assert.equal(layers.has('gate'), false, 'gate is no bare layer');
});

test('scenario: Unknown catcher', async () => {
  const { repo, short } = ledgerRepo();
  writeLedger(repo, [{ id: 7, introducing: short[0], fix: short[1], class: 'gate', caught_by: ['NO-SUCH-CHECK', 'gate'], correction: 'rule', summary: 'unknown catchers' }]);
  const findings = await run(repo);
  assert.deepEqual(located(findings), [
    `[ARCH-LEDGER] ${LEDGER_PATH}:1 defect 7: caught_by NO-SUCH-CHECK is no guardrail and no layer (tests, review, human)`,
    `[ARCH-LEDGER] ${LEDGER_PATH}:1 defect 7: caught_by gate is no guardrail and no layer (tests, review, human)`,
  ]);
  assert.deepEqual(findings.map((f) => f.subject), ['defect 7: caught_by NO-SUCH-CHECK is unknown', 'defect 7: caught_by gate is unknown']);
});

test('scenario: Fix before the defect', async () => {
  const { repo, short } = ledgerRepo();
  writeLedger(repo, [
    { id: 4, introducing: short[2], fix: short[0], class: 'tests', caught_by: [], correction: 'test', summary: 'fix before the defect' },
    { id: 5, introducing: short[1], fix: short[1], class: 'tests', caught_by: [], correction: 'test', summary: 'the same commit' },
  ]);
  assert.deepEqual(located(await run(repo)), [
    `[ARCH-LEDGER] ${LEDGER_PATH}:1 defect 4: fix ${short[0]} does not descend from introducing ${short[2]}`,
    `[ARCH-LEDGER] ${LEDGER_PATH}:2 defect 5: fix ${short[1]} does not descend from introducing ${short[1]}`,
  ]);
});

test('scenario: an unknown commit names the line; blank, malformed and oversized lines too', async () => {
  const { repo, short } = ledgerRepo();
  const good = { id: 1, introducing: short[0], fix: short[1], class: 'tests', caught_by: [], correction: 'test', summary: 'fine' };
  const bad = { id: 2, introducing: 'deadbeefdeadbeef', fix: short[1], class: 'tests', caught_by: [], correction: 'test', summary: 'unknown commit' };
  const swapped = { id: 3, introducing: short[2], fix: short[0], class: 'tests', caught_by: ['NO-SUCH-CHECK'], correction: 'test', summary: 'fix before introduction' };
  writeLedger(repo, [good, bad, swapped, '{"id": 4}', '   ', { ...good, id: 5, constructor: 'x' }, '{"id": 9007199254740993, "introducing": "abcdef1", "fix": "abcdef2", "class": "tests", "caught_by": [], "correction": "test", "summary": "big"}', good, '{not json']);
  const findings = await run(repo);
  const text = located(findings);
  for (const expected of [
    `[ARCH-LEDGER] ${LEDGER_PATH}:2 defect 2: introducing commit deadbeefdeadbeef does not resolve in the history of HEAD`,
    `[ARCH-LEDGER] ${LEDGER_PATH}:8 repeats defect id 1 of line 1`,
    `[ARCH-LEDGER] ${LEDGER_PATH}:3 defect 3: fix ${short[0]} does not descend from introducing ${short[2]}`,
    `[ARCH-LEDGER] ${LEDGER_PATH}:3 defect 3: caught_by NO-SUCH-CHECK is no guardrail and no layer (tests, review, human)`,
    `[ARCH-LEDGER] ${LEDGER_PATH}:5 is blank`,
    `[ARCH-LEDGER] ${LEDGER_PATH}:6 /constructor is not an allowed property`,
  ]) assert.ok(text.includes(expected), `${expected}\n${text.join('\n')}`);
  assert.ok(text.some((l) => l.startsWith(`[ARCH-LEDGER] ${LEDGER_PATH}:4 / lacks required property`)), text.join('\n'));
  assert.ok(text.some((l) => l.startsWith(`[ARCH-LEDGER] ${LEDGER_PATH}:7 /id must be <=`)), text.join('\n'));
  assert.ok(text.some((l) => l.startsWith(`[ARCH-LEDGER] ${LEDGER_PATH}:9 is not valid JSON`)), text.join('\n'));
  const subjects = new Map(findings.map((f) => [f.line, f.subject]));
  assert.equal(subjects.get(2), 'defect 2: introducing commit does not resolve');
  assert.equal(subjects.get(5), 'blank line');
  assert.equal(subjects.get(7), 'ledger line does not match the schema at /id');
  assert.equal(subjects.get(8), 'defect 1 repeats an id');
  assert.equal(subjects.get(9), 'line is not valid JSON');
  writeLedger(repo, []);
  repo.put(LEDGER_PATH, '');
  assert.deepEqual(await run(repo), [], 'an empty ledger is valid');
});

test('scenario: Invalid line', async () => {
  const { repo } = ledgerRepo();
  writeLedger(repo, ['{"id": 1}']);
  const findings = await run(repo);
  assert.ok(findings.length > 0);
  for (const f of findings) {
    assert.equal(f.guardrail, ID);
    assert.equal(f.path, LEDGER_PATH);
    assert.equal(f.line, 1);
  }
});

test('a missing ledger file is a finding', async () => {
  const { repo } = ledgerRepo();
  assert.deepEqual(await run(repo), [{ guardrail: ID, path: LEDGER_PATH, subject: 'ledger file is missing', message: 'does not exist', instead: 'create it with one JSON object per line' }]);
});

test('a root commit is replayed with "parent": { "sha": null }; naming any parent is refused', async () => {
  const { repo, c0, c1 } = ledgerRepo();
  repo.put(replayPath(GATE), reportText({ schema_version: 2, guardrail: GATE, commit: { sha: c0, fires: true }, parent: { sha: null, fires: false } }));
  writeLedger(repo, [{ id: 1, introducing: c0.slice(0, 12), fix: c1.slice(0, 12), class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'root' }]);
  assert.deepEqual(await run(repo), []);
  repo.put(replayPath(GATE), reportText({ schema_version: 2, guardrail: GATE, commit: { sha: c0, fires: true }, parent: { sha: c1, fires: false } }));
  assert.ok((await run(repo)).some((f) => f.message?.includes('is a root commit (expected "sha": null)')));
});

test('full SHA-256 commit ids are accepted', async (t) => {
  const probe = spawnSync('git', ['init', '-q', '--object-format=sha256', join(tempDir('square2-sha256-'), 'probe')], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip('git does not support the SHA-256 object format');
    return;
  }
  const spec = evidenceRepo((m) => { m.guardrails.push(prose()); }).model;
  const root = join(tempDir('square2-sha256-'), 'repo');
  mkdirSync(root);
  fixtureGit(root, ['init', '-q', '--object-format=sha256']);
  /** @param {string} path @param {string} text */
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    fixtureGit(root, ['add', '-A', '--', path]);
  };
  for (const [path, text] of Object.entries(modelTexts(spec))) put(path, text);
  fixtureGit(root, ['commit', '-q', '-m', 'model']);
  const c0 = fixtureGit(root, ['rev-parse', 'HEAD']);
  /** @type {string[]} */
  const shas = [];
  for (const n of [1, 2]) {
    put(`docs/note-${n}.md`, `note ${n}\n`);
    fixtureGit(root, ['commit', '-q', '-m', `commit ${n}`]);
    shas.push(fixtureGit(root, ['rev-parse', 'HEAD']));
  }
  const [c1 = '', c2 = ''] = shas;
  assert.equal(c1.length, 64);
  put(replayPath(GATE), reportText({ schema_version: 2, guardrail: GATE, commit: { sha: c1, fires: true }, parent: { sha: c0, fires: false } }));
  put(LEDGER_PATH, `${JSON.stringify({ id: 1, introducing: c1, fix: c2, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'full ids' })}\n`);
  assert.deepEqual(await run({ root }), []);
});

test('commits outside the history of HEAD cannot prove a ledger claim', async () => {
  const { repo, short } = ledgerRepo();
  const [intro = '', fix = ''] = short;
  repo.git(['branch', 'unmerged']);
  repo.git(['update-ref', 'HEAD', `${intro}^`]);
  writeLedger(repo, [{ id: 1, introducing: intro, fix, class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'side branch' }]);
  const text = located(await run(repo));
  assert.ok(text.includes(`[ARCH-LEDGER] ${LEDGER_PATH}:1 defect 1: introducing commit ${intro} does not resolve in the history of HEAD`), text.join('\n'));
  assert.ok(text.includes(`[ARCH-LEDGER] ${LEDGER_PATH}:1 defect 1: fix commit ${fix} does not resolve in the history of HEAD`), text.join('\n'));
  assert.ok(text.some((l) => l.includes(`caught_by ${GATE} has no replay evidence (the introducing commit does not resolve)`)), text.join('\n'));
});

test('a shallow clone is [S2-HISTORY]', async () => {
  const { repo, short } = ledgerRepo();
  writeLedger(repo, [{ id: 1, introducing: short[0], fix: short[1], class: 'gate', caught_by: [GATE], correction: 'rule', summary: 'x' }]);
  repo.commit('ledger');
  const clone = join(tempDir('square2-shallow-'), 'clone');
  const cloned = spawnSync('git', ['clone', '-q', '--depth', '2', `file://${repo.root}`, clone], { encoding: 'utf8' });
  assert.equal(cloned.status, 0, cloned.stderr);
  const ctx = await contextFor({ root: clone }, [ID]);
  const err = await toolErrorOf(() => ledger.check(ctx));
  assert.equal(err.code, 'S2-HISTORY');
});

test('the check returns no finding for an id it was not given', async () => {
  const { repo } = ledgerRepo();
  writeLedger(repo, ['   ']);
  assert.deepEqual(await ledger.check(await contextFor(repo, ['ARCH-RESERVED', 'ARCH-SYNC'])), { findings: [], version: 'builtin', unknown: [] });
});

test('git that cannot read the history is [S2-TOOL]', async () => {
  const { repo, short } = ledgerRepo();
  writeLedger(repo, [{ id: 1, introducing: short[0], fix: short[1], class: 'tests', caught_by: [], correction: 'test', summary: 'x' }]);
  const ctx = await contextFor(repo, [ID]);
  renameSync(join(repo.root, '.git'), join(repo.root, '.git-moved'));
  const err = await toolErrorOf(() => ledger.check(ctx));
  assert.equal(err.code, 'S2-TOOL');
});
