import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validate } from '../../src/base/schema.mjs';
import { check as ledger, LEDGER_PATH, replayPath } from '../../src/checks/builtin/ledger.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { tempDir } from '../support/model-fixture.mjs';
import { assertShape, cleanup, contextFor, evidenceRepo, toolErrorOf, withoutWrites } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-LEDGER';
const GATE = 'S2-NO-VENDOR';
const LINE_SCHEMA = JSON.parse(readFileSync(new URL('../../schemas/ledger-line.v1.json', import.meta.url), 'utf8'));

/** @param {Record<string, any>} report */
const reportText = (report) => `${JSON.stringify(report, null, 2)}\n`;

/**
 * @param {string} commit
 * @param {string | null} parent
 */
const report = (commit, parent) => reportText({ schema_version: 2, guardrail: GATE, commit: { sha: commit, fires: true }, parent: { sha: parent, fires: false } });

/** A repository with commits c0 (the model), c1, c2 and c3, and no replay report. */
function historyRepo() {
  const repo = evidenceRepo();
  const c0 = repo.git(['rev-parse', 'HEAD']);
  /** @type {string[]} */
  const shas = [];
  for (const n of [1, 2, 3]) {
    repo.put(`docs/note-${n}.md`, `note ${n}\n`);
    shas.push(repo.commit(`commit ${n}`));
  }
  const [c1 = '', c2 = '', c3 = ''] = shas;
  return { repo, c0, c1, c2, c3 };
}

/**
 * @param {{ put: (path: string, text: string) => void }} repo
 * @param {Array<Record<string, unknown> | string>} lines
 */
function writeLedger(repo, lines) {
  repo.put(LEDGER_PATH, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
}

/**
 * @param {number} id
 * @param {string} introducing
 * @param {string} fix
 * @param {string[]} caught
 */
const defect = (id, introducing, fix, caught = [GATE]) => ({ id, introducing, fix, class: 'gate', caught_by: caught, correction: 'rule', summary: `defect ${id}` });

/** @param {{ root: string }} repo */
async function run(repo) {
  const ctx = await contextFor(repo, [ID]);
  const res = await withoutWrites(repo.root, () => ledger.check(ctx));
  assertShape(res.findings, ID);
  return res.findings;
}

test('a link to a valid ledger outside the repository is no regular file, and it is not read', async () => {
  const { repo, c1, c2 } = historyRepo();
  const outside = tempDir('square2-ledger-outside-');
  writeFileSync(join(outside, 'defects.jsonl'), `${JSON.stringify(defect(1, c1, c2, ['tests']))}\n`);
  mkdirSync(join(repo.root, '.square2/ledger'), { recursive: true });
  symlinkSync(join(outside, 'defects.jsonl'), join(repo.root, LEDGER_PATH));
  assert.deepEqual(await run(repo), [{
    guardrail: ID,
    path: LEDGER_PATH,
    subject: 'ledger file is no regular file',
    message: 'is no regular file inside the repository (a symbolic link, a directory, or a path below a symbolic link)',
    instead: 'make the ledger a regular file, with no symbolic link on its path',
  }]);
});

test('a ledger below a linked directory, and a directory at the path, are no regular file', async () => {
  const linked = historyRepo();
  const outside = tempDir('square2-ledger-dir-');
  writeFileSync(join(outside, 'defects.jsonl'), '   \n');
  symlinkSync(outside, join(linked.repo.root, '.square2/ledger'));
  assert.deepEqual((await run(linked.repo)).map((f) => f.subject), ['ledger file is no regular file']);

  const dir = historyRepo();
  mkdirSync(join(dir.repo.root, LEDGER_PATH), { recursive: true });
  writeFileSync(join(dir.repo.root, LEDGER_PATH, 'x'), '');
  assert.deepEqual((await run(dir.repo)).map((f) => f.subject), ['ledger file is no regular file']);

  const missing = historyRepo();
  assert.deepEqual((await run(missing.repo)).map((f) => f.subject), ['ledger file is missing']);
});

test('the findings of a line tell its schema problems apart', async () => {
  const { repo } = historyRepo();
  const longKey = 'k'.repeat(10_000);
  writeLedger(repo, [
    '{"id": 1}',
    JSON.stringify({ ...defect(2, 'abcdef1', 'abcdef2'), 'a\nb': 1 }),
    JSON.stringify({ ...defect(3, 'abcdef1', 'abcdef2'), [longKey]: 1 }),
    JSON.stringify({ ...defect(4, 'abcdef1', 'abcdef2'), class: 'nobody' }),
    JSON.stringify({ ...defect(0, 'abcdef1', 'abcdef2') }),
    JSON.stringify({ ...defect(0, 'abcdef1', 'abcdef2'), other: 1 }),
    JSON.stringify({ ...defect(-1, 'abcdef1', 'abcdef2'), another: 1 }),
  ]);
  const ctx = await contextFor(repo, [ID]);
  const { findings } = await ledger.check(ctx);
  const first = findings.filter((f) => f.line === 1);
  assert.deepEqual(first.map((f) => f.subject).sort(), ['caught_by', 'class', 'correction', 'fix', 'introducing', 'summary'].map((k) => `defect 1: ledger line lacks the property ${k}`));
  assert.ok(first.every((f) => f.message?.startsWith('/ lacks required property ')));
  const second = findings.find((f) => f.line === 2);
  assert.equal(second?.subject, 'defect 2: ledger line has an unknown property');
  assert.equal(second?.message, `${JSON.stringify('/a\nb')} is not an allowed property`);
  const third = findings.find((f) => f.line === 3);
  assert.equal(third?.subject, 'defect 3: ledger line has an unknown property');
  assert.equal(third?.message, `${JSON.stringify(`/${longKey}`.slice(0, 80))} is not an allowed property`);
  assert.equal(findings.find((f) => f.line === 4)?.subject, 'defect 4: ledger line does not match the schema at /class');
  assert.equal(findings.find((f) => f.line === 5)?.subject, 'ledger line does not match the schema at /id');
  const unknown = findings.filter((f) => f.line === 6 || f.line === 7).filter((f) => f.subject.includes('unknown'));
  assert.deepEqual(unknown.map((f) => f.subject), ['ledger line has an unknown property', 'ledger line has an unknown property']);
  assert.deepEqual(unknown.map((f) => f.message), ['/other is not an allowed property', '/another is not an allowed property']);
  const final = finalizeFindings(findings, ctx.guardrails);
  const ofFirst = final.filter((f) => f.line === 1);
  assert.equal(new Set(ofFirst.map((f) => f.fingerprint)).size, 6);
  assert.equal(final.length, findings.length);
});

test('caught_by: guardrail ids of any case or one lower-case word', () => {
  const caught = (/** @type {string[]} */ ids) => validate({ ...defect(1, 'abcdef1', 'abcdef2'), caught_by: ids }, LINE_SCHEMA);
  assert.deepEqual(caught(['S2-DEP-x', 'ARCH-UNIT', 'tests', 'review', 'human', 'gate']), []);
  for (const bad of ['Nobody', 'two words', 'S2-', '-S2', '']) assert.notDeepEqual(caught([bad]), [], bad);
});

test('a gate guardrail proves two catches with two reports, one at each place', async () => {
  const { repo, c0, c1, c2, c3 } = historyRepo();
  repo.put(replayPath(GATE), report(c1, c0));
  repo.put(`.square2/replay/${GATE}/second.json`, report(c2, c1));
  writeLedger(repo, [defect(1, c1.slice(0, 12), c3.slice(0, 12)), defect(2, c2.slice(0, 12), c3.slice(0, 12))]);
  assert.deepEqual(await run(repo), []);
});

test('a report two levels down or not tracked does not count', async () => {
  const { repo, c0, c1, c2, c3 } = historyRepo();
  repo.put(replayPath(GATE), report(c1, c0));
  repo.put(`.square2/replay/${GATE}/deep/second.json`, report(c2, c1));
  writeFileSync(join(repo.root, `.square2/replay/${GATE}/third.json`), report(c2, c1));
  writeLedger(repo, [defect(2, c2.slice(0, 12), c3.slice(0, 12))]);
  const findings = await run(repo);
  assert.deepEqual(findings.map((f) => f.subject), [`defect 2: caught_by ${GATE} has no replay evidence`]);
  assert.match(findings[0]?.message ?? '', /none of the 1 replay reports of S2-NO-VENDOR replays/);
});

test('the three messages of a catch without evidence', async () => {
  const none = historyRepo();
  writeLedger(none.repo, [defect(1, none.c1.slice(0, 12), none.c3.slice(0, 12))]);
  const [missing] = await run(none.repo);
  assert.equal(missing?.message, `defect 1: caught_by ${GATE} has no replay evidence (replay names ${replayPath(GATE)}, which is not tracked)`);
  assert.equal(missing?.instead, `record a replay of ${GATE} on ${none.c1.slice(0, 12)} in ${replayPath(GATE)} or below .square2/replay/${GATE}/, or remove the claim`);

  const other = historyRepo();
  other.repo.put(replayPath(GATE), report(other.c1, other.c0));
  other.repo.put(`.square2/replay/${GATE}/a.json`, reportText({ schema_version: 2, guardrail: GATE, commit: { sha: other.c2, fires: false }, parent: { sha: other.c1, fires: false } }));
  other.repo.put(`.square2/replay/${GATE}/b.json`, reportText({ schema_version: 2, guardrail: GATE, commit: { sha: other.c2, fires: true }, parent: { sha: other.c1, fires: true } }));
  writeLedger(other.repo, [defect(2, other.c2.slice(0, 12), other.c3.slice(0, 12))]);
  assert.equal((await run(other.repo))[0]?.message, `defect 2: caught_by ${GATE} has no replay evidence (replay .square2/replay/${GATE}/a.json shows ${GATE} silent on ${other.c2.slice(0, 12)})`);

  const all = historyRepo();
  all.repo.put(replayPath(GATE), report(all.c1, all.c0));
  all.repo.put(`.square2/replay/${GATE}/x.json`, report(all.c3, all.c2));
  writeLedger(all.repo, [defect(3, all.c2.slice(0, 12), all.c3.slice(0, 12))]);
  const message = (await run(all.repo))[0]?.message ?? '';
  assert.ok(message.endsWith(`none of the 2 replay reports of ${GATE} replays ${all.c2.slice(0, 12)})`), message);
});

test('a shallow clone whose ledger holds only invalid lines gives findings, not [S2-HISTORY]', async () => {
  const { repo } = historyRepo();
  writeLedger(repo, ['   ', '{"id": 1}']);
  repo.commit('ledger');
  const clone = join(tempDir('square2-shallow-'), 'clone');
  const cloned = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${repo.root}`, clone], { encoding: 'utf8' });
  assert.equal(cloned.status, 0, cloned.stderr);
  const findings = await run({ root: clone });
  assert.ok(findings.length > 1);
  writeFileSync(join(clone, LEDGER_PATH), `${JSON.stringify(defect(1, 'abcdef1', 'abcdef2', ['tests']))}\n`);
  assert.equal((await toolErrorOf(async () => ledger.check(await contextFor({ root: clone }, [ID])))).code, 'S2-HISTORY');
});

test('the fingerprints of different faults differ', async () => {
  const { repo, c0, c1, c2 } = historyRepo();
  repo.put(replayPath(GATE), report(c1, c0));
  writeLedger(repo, [
    '   ',
    '{not json',
    '{"id": 3}',
    defect(4, 'deadbeefdeadbeef', c2.slice(0, 12), ['tests']),
    defect(5, c2.slice(0, 12), c1.slice(0, 12), ['tests']),
    defect(6, c1.slice(0, 12), c2.slice(0, 12), ['NO-SUCH-CHECK']),
    defect(7, c2.slice(0, 12), c2.slice(0, 12), ['ARCH-UNIT']),
    defect(4, c1.slice(0, 12), c2.slice(0, 12), ['tests']),
  ]);
  const ctx = await contextFor(repo, [ID]);
  const { findings } = await ledger.check(ctx);
  const final = finalizeFindings(findings, ctx.guardrails);
  const kinds = new Set(final.map((f) => f.subject));
  assert.ok(kinds.size >= 10, [...kinds].join('\n'));
  assert.equal(new Set(final.map((f) => f.fingerprint)).size, kinds.size);
});

test('replayPath names the replay report of a guardrail below .square2/replay', () => {
  assert.equal(replayPath('S2-A-B'), '.square2/replay/S2-A-B.json');
});
