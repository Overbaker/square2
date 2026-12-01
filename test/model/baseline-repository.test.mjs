import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { parseBaseline } from '../../src/model/evidence.mjs';
import { MODEL_FILES, readModelTexts } from '../../src/model/load.mjs';
import { TODAY } from '../support/model-fixture.mjs';

/**
 * @param {string} path
 * @returns {string}
 */
function baselineWith(path) {
  const entry = { fingerprint: fingerprint('S2-A-B', path, 'pg'), guardrail: 'S2-A-B', path, subject: 'pg', count: 1 };
  return `${JSON.stringify({ schema_version: 2, entries: [entry] }, null, 2)}\n`;
}

test('a baseline entry with the repository path "." loads', () => {
  const text = baselineWith('.');
  const parsed = parseBaseline(text);
  assert.deepEqual(parsed.problems, []);
  assert.equal(parsed.baseline.entries[0].path, '.');
  assert.equal(parsed.baseline.entries[0].fingerprint, fingerprint('S2-A-B', '.', 'pg'));
  const model = readModelTexts({ baseline: text }, { today: TODAY });
  assert.deepEqual(model.diagnostics.filter((d) => d.includes(MODEL_FILES.baseline)), []);
  assert.equal(model.evidence.baseline.entries.length, 1);
});

test('a baseline entry with another path made of dots is refused, and the problem names the path', () => {
  /** @type {Array<[string, RegExp]>} */
  const cases = [['./', /empty path/], ['./.', /empty path/], ['/.', /absolute path/], ['//./.', /absolute path/], ['..', /'\.\.' segment/], ['./..', /'\.\.' segment/], ['a/../b', /'\.\.' segment/]];
  for (const [path, why] of cases) {
    const entry = { fingerprint: fingerprint('S2-A-B', 'x', 'pg'), guardrail: 'S2-A-B', path, subject: 'pg', count: 1 };
    const parsed = parseBaseline(`${JSON.stringify({ schema_version: 2, entries: [entry] }, null, 2)}\n`);
    assert.ok(parsed.problems.some((p) => p.includes(`(S2-A-B ${path})`) && why.test(p)), `${path}: ${parsed.problems.join(' | ')}`);
    assert.deepEqual(parsed.baseline.entries, []);
  }
});
