import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { globProblem } from '../../src/base/glob.mjs';
import { MODEL_FILES, readModelTexts } from '../../src/model/load.mjs';
import { ENGINE_ID, TODAY, baseModel, modelTexts } from '../support/model-fixture.mjs';

/**
 * @param {{ pattern?: string, minLength?: number, allOf?: Array<{ not: { pattern: string } }> }} schema
 * @param {string} s
 * @returns {boolean}
 */
function schemaStringAccepts(schema, s) {
  return (
    s.length >= (schema.minLength ?? 0) &&
    (schema.pattern === undefined || new RegExp(schema.pattern, 'u').test(s)) &&
    (schema.allOf ?? []).every((c) => !new RegExp(c.not.pattern, 'u').test(s))
  );
}

const GLOB_CORPUS = [
  'src/**', '**', '*', 'a/*.ts', './src/**', './/src', './C:/x', '.\\C:\\x', 'C:/x', 'c:\\x', '/abs', '\\abs',
  'a/../b', '../x', 'a/..', '..', '...', 'a..b', '.', './', '', '   ', ' src/** ', 'a\u0000b', 'a/b\u001f', 'a\\b/**', 'x/C:/y',
];

/**
 * @param {string} scope
 * @returns {boolean} whether the model with this scope on its engine guardrail loads without a line
 */
function modelAccepts(scope) {
  const m = baseModel();
  const g = /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === ENGINE_ID));
  g.scope = [scope];
  const t = modelTexts(m);
  const texts = Object.fromEntries(Object.entries(MODEL_FILES).map(([k, path]) => [k, t[path] ?? null]));
  return readModelTexts(texts, { today: TODAY }).diagnostics.length === 0;
}

test('model schema globs agree with the model code; exclude: [] is allowed', () => {
  const schema = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8'));
  const glob = schema.$defs.glob;
  for (const s of GLOB_CORPUS) {
    const code = modelAccepts(s);
    assert.equal(schemaStringAccepts(glob, s), code, JSON.stringify(s));
  }
  const exclude = schema.$defs.guardrail.properties.exclude;
  assert.equal(exclude.minItems ?? 0, 0);
});

test('the schema glob refuses every glob that globProblem refuses', () => {
  const glob = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8')).$defs.glob;
  for (const s of GLOB_CORPUS) {
    if (globProblem(s) !== null) assert.equal(schemaStringAccepts(glob, s), false, JSON.stringify(s));
  }
});
