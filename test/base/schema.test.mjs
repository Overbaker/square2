import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SchemaDefinitionError, validate } from '../../src/base/schema.mjs';

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { $ref: '#/$defs/id' }, n: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
  anyOf: [{ required: ['n'] }, { properties: { id: { const: 'free' } } }],
  $defs: { id: { type: 'string', pattern: '^[a-z]+$' } },
};

test('schema subset: types, required, additionalProperties, anyOf, $ref and own properties only', () => {
  assert.deepEqual(validate(['x', 'x'], { type: 'array', uniqueItems: true }), [{ pointer: '/1', message: 'duplicates an earlier item' }]);
  assert.deepEqual(validate({ id: 'abc', n: 2 }, schema), []);
  assert.deepEqual(validate({ id: 'free' }, schema), []);
  const messages = validate({ id: 'ABC', n: 0, extra: true }, schema).map((e) => `${e.pointer} ${e.message}`);
  assert.ok(messages.includes('/id must match ^[a-z]+$'), messages.join('; '));
  assert.ok(messages.includes('/n must be >= 1'), messages.join('; '));
  assert.ok(messages.includes('/extra is not an allowed property'), messages.join('; '));
  for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    const value = JSON.parse(`{"id": "abc", "n": 1, "${key}": 1}`);
    assert.ok(validate(value, schema).some((e) => e.message === 'is not an allowed property'), `${key} must be refused`);
  }
  assert.ok(validate(JSON.parse('{"id": "abc", "n": 9007199254740993}'), schema).some((e) => e.message.startsWith('must be <=')));
  assert.throws(() => validate(1, { format: 'date' }), /unsupported schema keyword "format"/);
  assert.throws(() => validate(1, { format: 'date' }), SchemaDefinitionError);
});

test('an x-policy annotation does not change validation', () => {
  /** @param {unknown} value @returns {unknown} */
  const annotate = (value) => {
    if (Array.isArray(value)) return value.map(annotate);
    if (value === null || typeof value !== 'object') return value;
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = k === 'properties' || k === '$defs'
        ? Object.fromEntries(Object.entries(/** @type {Record<string, unknown>} */ (v)).map(([name, sub]) => [name, annotate(sub)]))
        : annotate(v);
    }
    out['x-policy'] = 'coverage';
    return out;
  };
  const annotated = /** @type {Record<string, unknown>} */ (annotate(schema));
  assert.equal(annotated['x-policy'], 'coverage');
  for (const value of [{ id: 'abc', n: 2 }, { id: 'free' }, { id: 'ABC', n: 0, extra: true }, { n: 1 }, 'x', null, [1]]) {
    assert.deepEqual(validate(value, annotated), validate(value, schema), JSON.stringify(value));
  }
  assert.deepEqual(validate(3, { type: 'integer', minimum: 1, 'x-policy': 'minimum' }), []);
  assert.deepEqual(validate(0, { type: 'integer', minimum: 1, 'x-policy': 'minimum' }), [{ pointer: '', message: 'must be >= 1' }]);
});
