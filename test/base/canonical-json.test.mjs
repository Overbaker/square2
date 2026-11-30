import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { canonicalDocument, canonicalStringify, compareStrings } from '../../src/base/canonical-json.mjs';

test('keys are sorted at every level', () => {
  assert.equal(canonicalStringify({ b: 1, a: { d: 2, c: [3, 1] } }), '{"a":{"c":[3,1],"d":2},"b":1}');
  assert.equal(canonicalStringify({ b: 1, a: [3, 1] }, { sortArrays: true }), '{"a":[1,3],"b":1}');
  assert.equal(canonicalDocument({ b: [], a: {} }), '{\n  "a": {},\n  "b": []\n}\n');
  assert.equal(compareStrings('B', 'a'), -1);
  assert.equal(compareStrings('a', 'a'), 0);
});

test('undefined object values are dropped', () => {
  assert.equal(canonicalStringify({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(canonicalStringify({ a: undefined }), '{}');
});

test('an unsupported type throws', () => {
  assert.throws(() => canonicalStringify({ a: NaN }), TypeError);
  assert.throws(() => canonicalStringify(Infinity), TypeError);
  assert.throws(() => canonicalStringify({ a: 1n }), /unsupported type bigint/);
  assert.throws(() => canonicalStringify([() => 1]), /unsupported type function/);
  assert.throws(() => canonicalStringify([undefined]), /unsupported type undefined/);
});

test('round trip: parse(canonical(x)) equals x, and canonical form is a fixed point', () => {
  fc.assert(
    fc.property(fc.jsonValue(), fc.constantFrom(0, 2), (value, indent) => {
      const text = canonicalStringify(value, { indent });
      const parsed = JSON.parse(text);
      assert.deepEqual(parsed, JSON.parse(JSON.stringify(value)));
      assert.equal(canonicalStringify(parsed, { indent }), text);
      assert.equal(canonicalDocument(parsed), canonicalDocument(JSON.parse(canonicalDocument(value))));
    }),
    { numRuns: 300 },
  );
});
