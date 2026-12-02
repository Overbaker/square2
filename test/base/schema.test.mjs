import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_PATTERN_INPUT, SchemaDefinitionError, validate } from '../../src/base/schema.mjs';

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

test('a pattern never runs on a text longer than 1048576 characters', () => {
  const model = JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8'));
  const ledger = JSON.parse(readFileSync(new URL('../../schemas/ledger-line.v1.json', import.meta.url), 'utf8'));
  const long = 'a-'.repeat(4_000_000);
  const caughtBy = ledger.properties.caught_by.items;
  const guardrailId = model.$defs.guardrail.properties.id;
  for (const [schema, root] of [[caughtBy, ledger], [guardrailId, model]]) {
    assert.deepEqual(validate(long, schema, root, '/x'), [{ pointer: '/x', message: 'must have at most 1048576 characters' }]);
  }
  assert.equal(MAX_PATTERN_INPUT, 1_048_576);
  const exact = 'a'.repeat(1_048_576);
  assert.deepEqual(validate(exact, { type: 'string', pattern: '^a+$' }), []);
  assert.deepEqual(validate(exact, { type: 'string', pattern: '^b' }), [{ pointer: '', message: 'must match ^b' }]);
  const astral = '\u{1F600}'.repeat(1_048_576);
  assert.deepEqual(validate(astral, { type: 'string', pattern: '^\\u{1F600}+$' }), [], 'characters are code points');
  assert.deepEqual(validate(`${astral}x`, { type: 'string', pattern: '^\\u{1F600}+$' }), [{ pointer: '', message: 'must have at most 1048576 characters' }]);
});

test('a text of 100000000 characters is refused at once, without walking it', () => {
  const huge = 'x'.repeat(100_000_000);
  const schema = { type: 'string', minLength: 1, pattern: '\\S' };
  let best = Infinity;
  for (let round = 0; round < 3; round++) {
    const start = performance.now();
    assert.deepEqual(validate(huge, schema), [{ pointer: '', message: 'must have at most 1048576 characters' }]);
    best = Math.min(best, performance.now() - start);
  }
  assert.ok(best < 1000, `best of three took ${best} ms`);
});

test('minLength and the pattern bound count code points around their bounds', () => {
  const emoji = '\u{1F600}';
  const min = { type: 'string', minLength: 3 };
  assert.deepEqual(validate('ab', min), [{ pointer: '', message: 'must have at least 3 characters' }]);
  assert.deepEqual(validate('abc', min), []);
  assert.deepEqual(validate(emoji + emoji, min), [{ pointer: '', message: 'must have at least 3 characters' }], 'four code units, two code points');
  assert.deepEqual(validate(emoji + emoji + emoji, min), []);
  assert.deepEqual(validate(`${emoji}${emoji}a`, min), []);
  assert.deepEqual(validate('\ud800\ud800', min), [{ pointer: '', message: 'must have at least 3 characters' }], 'lone surrogates count one each');
  assert.deepEqual(validate('\ud800\ud800\ud800', min), []);
  assert.deepEqual(validate('', { type: 'string', minLength: 1 }), [{ pointer: '', message: 'must have at least 1 characters' }]);
  const pattern = { type: 'string', pattern: '^[a\\u{1F600}]+$' };
  const tooLong = [{ pointer: '', message: 'must have at most 1048576 characters' }];
  assert.deepEqual(validate('a'.repeat(1_048_576), pattern), []);
  assert.deepEqual(validate('a'.repeat(1_048_577), pattern), tooLong);
  assert.deepEqual(validate(emoji.repeat(1_048_576), pattern), [], 'twice the bound in code units, the bound in code points');
  assert.deepEqual(validate(`${emoji.repeat(1_048_575)}aa`, pattern), tooLong);
  assert.deepEqual(validate(`a${emoji.repeat(1_048_576)}`, pattern), tooLong, 'more than twice the bound in code units');
});

test('maxItems: at the limit valid, over it an error; also a limit of 0', () => {
  const three = { type: 'array', maxItems: 3 };
  assert.deepEqual(validate([1, 2, 3], three), []);
  assert.deepEqual(validate([1, 2, 3, 4], three), [{ pointer: '', message: 'must have at most 3 item(s)' }]);
  const none = { type: 'array', maxItems: 0 };
  assert.deepEqual(validate([], none), []);
  assert.deepEqual(validate([1], none), [{ pointer: '', message: 'must have at most 0 item(s)' }]);
});
