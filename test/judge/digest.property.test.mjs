import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { canonicalStringify } from '../../src/base/canonical-json.mjs';
import { sha256Hex } from '../../src/base/fingerprint.mjs';
import { DIGEST_PREFIX, normalizeJson, policyDigest, sortChanges } from '../../src/judge/digest.mjs';

/** JSON values with the values that canonical JSON refuses mixed in: undefined, -0 and numbers that are not finite. */
const { value: loose } = fc.letrec((tie) => ({
  value: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constantFrom(undefined, -0, 0, NaN, Infinity, -Infinity, null, true, false),
    fc.double(),
    fc.integer(),
    fc.string(),
    fc.array(tie('value'), { maxLength: 4 }),
    fc.dictionary(fc.string({ maxLength: 4 }), tie('value'), { maxKeys: 4 }),
  ),
}));

const changes = fc.array(fc.tuple(fc.string({ maxLength: 12 }), loose, loose), { maxLength: 8 });

/**
 * @param {unknown} v
 * @param {number} seed
 * @returns {unknown} the value with the keys of every object in another order
 */
function shuffledKeys(v, seed) {
  if (Array.isArray(v)) return v.map((x, i) => shuffledKeys(x, seed + i));
  if (v === null || typeof v !== 'object') return v;
  const entries = Object.entries(v).map(([k, x], i) => /** @type {[string, unknown]} */ ([k, shuffledKeys(x, seed + i)]));
  const rotated = entries.length === 0 ? entries : [...entries.slice(seed % entries.length), ...entries.slice(0, seed % entries.length)];
  return Object.fromEntries(seed % 2 === 0 ? rotated.reverse() : rotated);
}

test('P7 the digest never throws and does not depend on the order of entries or keys', () => {
  fc.assert(fc.property(changes, fc.nat(), (list, seed) => {
    const digest = policyDigest(list);
    assert.match(digest, /^[0-9a-f]{64}$/);
    const reordered = [...list].map((c) => /** @type {unknown} */ (shuffledKeys(c, seed))).reverse();
    const rotated = reordered.length === 0 ? reordered : [...reordered.slice(seed % reordered.length), ...reordered.slice(0, seed % reordered.length)];
    assert.equal(policyDigest(rotated), digest);
  }), { numRuns: 300 });
});

test('P7 undefined is null, -0 is 0, and a number that is not finite is null, on either side', () => {
  fc.assert(fc.property(fc.string(), (key) => {
    assert.equal(policyDigest([[key, undefined, -0]]), policyDigest([[key, null, 0]]));
    assert.equal(policyDigest([[key, NaN, { a: undefined, b: [undefined, Infinity] }]]), policyDigest([[key, null, { b: [null, null] }]]));
  }));
  assert.equal(normalizeJson(10n), '10');
  const self = /** @type {Record<string, unknown>} */ ({ a: 1 });
  self.self = self;
  assert.deepEqual(normalizeJson(self), { a: 1, self: null });
  /** @type {unknown} */
  let deep = 'leaf';
  for (let i = 0; i < 100_000; i++) deep = [deep];
  assert.match(policyDigest([['deep', deep, null]]), /^[0-9a-f]{64}$/);
});

test('P7 the digest is the hash of the fixed prefix and the canonical JSON of the changes sorted by key', () => {
  const list = [['policy.protected', ['a/**'], []], ['file b', null, { mode: '100644', oid: 'x' }]];
  const sorted = [['file b', null, { mode: '100644', oid: 'x' }], ['policy.protected', ['a/**'], []]];
  assert.equal(policyDigest(list), sha256Hex(DIGEST_PREFIX + canonicalStringify(sorted)));
  assert.deepEqual(sortChanges(list), sorted);
});

test('P7 any input gives a digest: entries that are no lists, keys that are no text, a list that is no list', () => {
  fc.assert(fc.property(fc.array(fc.oneof(loose, fc.tuple(loose, loose, loose)), { maxLength: 5 }), (list) => {
    assert.match(policyDigest(list), /^[0-9a-f]{64}$/);
  }), { numRuns: 200 });
  for (const odd of [null, undefined, 'text', 42, { a: 1 }, [Symbol('s')], [[Symbol('k'), () => 1, 2n]]]) {
    assert.match(policyDigest(odd), /^[0-9a-f]{64}$/);
  }
});
