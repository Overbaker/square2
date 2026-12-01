import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check as ledger, checkDefects, LEDGER_PATH, MAX_LINE, readLedger, shownPointer } from '../../src/checks/builtin/ledger.mjs';
import { proofContext } from '../../src/model/proof.mjs';
import { tempDir } from '../support/model-fixture.mjs';
import { cleanup, contextFor, evidenceRepo, toolErrorOf } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-LEDGER';

/** @param {number} id */
const defect = (id) => ({ id, introducing: 'abcdef1', fix: 'abcdef2', class: 'tests', caught_by: [], correction: 'test', summary: `defect ${id}` });

/**
 * @param {string[]} lines
 * @returns {import('../../src/checks/index.mjs').RawFinding[]}
 */
function findingsOf(lines) {
  const root = tempDir('square2-ledger-bounds-');
  mkdirSync(join(root, '.square2/ledger'), { recursive: true });
  writeFileSync(join(root, LEDGER_PATH), lines.map((l) => `${l}\n`).join(''));
  return readLedger(root).findings;
}

test('a line longer than 65536 characters is one finding and is not parsed', () => {
  assert.equal(MAX_LINE, 65_536);
  const long = `{${'x'.repeat(MAX_LINE)}`;
  const findings = findingsOf([long]);
  assert.deepEqual(findings.map((f) => [f.line, f.subject]), [[1, 'ledger line is too long']]);
  assert.equal(findings[0]?.message, `is longer than ${MAX_LINE} UTF-16 code units`);
  const base = JSON.stringify(defect(1));
  const exact = JSON.stringify({ ...defect(1), summary: 's'.repeat(MAX_LINE - base.length + 'defect 1'.length) });
  assert.equal(exact.length, MAX_LINE);
  assert.deepEqual(findingsOf([exact]), [], 'a line of exactly 65536 characters is parsed');
});

test('the unknown properties of one line are one finding', () => {
  const keys = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${String(i).padStart(4, '0')}`, 1]));
  const many = findingsOf([JSON.stringify({ ...defect(1), ...keys })]);
  assert.deepEqual(many.map((f) => f.subject), ['defect 1: ledger line has an unknown property']);
  assert.equal(many[0]?.message, '/k0000, /k0001, /k0002 and 4997 more are not allowed properties');
  const two = findingsOf([JSON.stringify({ ...defect(1), zeta: 1, alpha: 2 })]);
  assert.deepEqual(two.map((f) => f.message), ['/alpha, /zeta are not allowed properties']);
  const one = findingsOf([JSON.stringify({ ...defect(1), constructor: 'x' })]);
  assert.deepEqual(one.map((f) => f.message), ['/constructor is not an allowed property']);
});

test('a pointer is cut to 80 characters, never inside a surrogate pair, and then written as JSON', () => {
  const separator = findingsOf([JSON.stringify({ ...defect(1), 'a\u2028b\u0085c': 1 })]);
  const message = separator[0]?.message ?? '';
  assert.equal(message, '"/a\\u2028b\\u0085c" is not an allowed property');
  assert.doesNotMatch(message, /[\u2028\u2029\u0085]/);
  assert.equal(shownPointer('/plain'), '/plain');
  assert.equal(shownPointer(`/${'k'.repeat(100)}`), JSON.stringify(`/${'k'.repeat(79)}`));
  const astral = `/${'k'.repeat(78)}\u{1F600}tail`;
  assert.equal(shownPointer(astral), JSON.stringify(`/${'k'.repeat(78)}`));
  assert.equal(shownPointer(`/${'k'.repeat(77)}\u{1F600}tail`), JSON.stringify(`/${'k'.repeat(77)}\u{1F600}`));
  const start = performance.now();
  shownPointer(`/${'k'.repeat(10_000_000)}`);
  assert.ok(performance.now() - start < 1000);
});

test('checkDefects called alone turns a failing git into [S2-TOOL]', async () => {
  const root = tempDir('square2-ledger-nogit-');
  const ctx = proofContext(root, { index: new Map(), anchors: [] });
  const line = { ...defect(1), line: 1, class: /** @type {const} */ ('tests') };
  const err = await toolErrorOf(() => checkDefects(ctx, [line], []));
  assert.equal(err.code, 'S2-TOOL');
});

test('.square2/ledger as a regular file: the ledger file is missing', async () => {
  const repo = evidenceRepo();
  repo.put('.square2/ledger', 'not a directory\n');
  const ctx = await contextFor(repo, [ID]);
  assert.deepEqual((await ledger.check(ctx)).findings.map((f) => f.subject), ['ledger file is missing']);
});
