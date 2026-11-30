import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import picomatch from 'picomatch';
import { globProblem, globToRegExp, matchGlob } from '../../src/base/glob.mjs';

const RUNS = { numRuns: 2000 };

/**
 * @typedef {{ kind: 'lit', text: string } | { kind: 'star' } | { kind: 'any' }
 *   | { kind: 'brace', alternatives: string[] } | { kind: 'class', negate: '' | '!' | '^', body: string, plus?: boolean }} Token
 * @typedef {{ kind: 'globstar' } | { kind: 'segment', tokens: Token[] }} Segment
 */

/** @param {Token} t @returns {string} */
function tokenGlob(t) {
  switch (t.kind) {
    case 'lit': return t.text;
    case 'star': return '*';
    case 'any': return '?';
    case 'brace': return `{${t.alternatives.join(',')}}`;
    case 'class': return `[${t.negate}${t.body}]${t.plus ? '+' : ''}`;
  }
}

/** @param {string} body @returns {string} the body with a `-` at its start or end written as a literal */
const dashes = (body) => body.replace(/^-|-$/g, '\\-');

/** @param {Token} t @returns {string} */
function tokenRegExp(t) {
  switch (t.kind) {
    case 'lit': return t.text;
    case 'star': return '[^/]*';
    case 'any': return '[^/]';
    case 'brace': return `(?:${t.alternatives.join('|')})`;
    case 'class': return `${t.negate === '' ? `[${dashes(t.body.replace(/[[\]]/g, '\\$&'))}]` : `[^/${dashes(t.body)}]`}${t.plus ? '+' : ''}`;
  }
}

/** @param {Segment[]} segments @returns {string} */
function toGlob(segments) {
  return segments.map((s) => (s.kind === 'globstar' ? '**' : s.tokens.map(tokenGlob).join(''))).join('/');
}

/**
 * The reference translation: a whole-segment `**` before another segment is zero or more
 * segments with their slashes; a last `**` is any rest of the path after the slash before it.
 * @param {Segment[]} segments
 * @returns {RegExp}
 */
function reference(segments) {
  let re = '';
  segments.forEach((s, k) => {
    const last = k === segments.length - 1;
    if (s.kind === 'globstar') re += last ? '.*' : '(?:.*/)?';
    else re += s.tokens.map(tokenRegExp).join('') + (last ? '' : '/');
  });
  return new RegExp(`^${re}$`, 's');
}

const letter = fc.constantFrom('a', 'b', 'c');
const word = fc.array(letter, { minLength: 1, maxLength: 2 }).map((l) => l.join(''));

const classBody = fc.oneof(fc.uniqueArray(letter, { minLength: 1, maxLength: 3 }).map((l) => l.join('')), fc.constantFrom('a-b', 'b-c'));
const dashBody = fc.constantFrom('-', '-a', 'b-', '-ab', 'a-c-');
const anyBody = fc.oneof(classBody, dashBody);

/**
 * @param {readonly ('' | '!' | '^')[]} negations
 * @param {boolean} [extended] classes may be followed by `+`, and `[[]` and `[]]` are class bodies
 * @returns {fc.Arbitrary<Token>}
 */
const token = (negations, extended = false) => fc.oneof(
  letter.map((text) => /** @type {Token} */ ({ kind: 'lit', text })),
  fc.constant(/** @type {Token} */ ({ kind: 'star' })),
  fc.constant(/** @type {Token} */ ({ kind: 'any' })),
  fc.uniqueArray(word, { minLength: 2, maxLength: 3 }).map((alternatives) => /** @type {Token} */ ({ kind: 'brace', alternatives })),
  fc.record({
    negate: fc.constantFrom(...negations),
    body: anyBody,
    plus: fc.constant(false),
  }).map(({ negate, body, plus }) => /** @type {Token} */ ({ kind: 'class', negate, body, plus })),
  ...(extended
    ? [
      fc.record({
        negate: fc.constantFrom(...negations),
        body: anyBody,
        plus: fc.boolean(),
      }).map(({ negate, body, plus }) => /** @type {Token} */ ({ kind: 'class', negate, body, plus })),
      fc.record({ body: fc.constantFrom('[', ']'), plus: fc.boolean() })
        .map(({ body, plus }) => /** @type {Token} */ ({ kind: 'class', negate: '', body, plus })),
    ]
    : []),
);

/**
 * @param {readonly ('' | '!' | '^')[]} negations
 * @param {boolean} [extended]
 * @returns {fc.Arbitrary<Segment>}
 */
const segment = (negations, extended = false) => fc.oneof(
  { weight: 1, arbitrary: fc.constant(/** @type {Segment} */ ({ kind: 'globstar' })) },
  {
    weight: 4,
    arbitrary: fc.array(token(negations, extended), { minLength: 1, maxLength: 3 })
      .filter((tokens) => !tokens.map(tokenGlob).join('').includes('**'))
      .map((tokens) => /** @type {Segment} */ ({ kind: 'segment', tokens })),
  },
);

/**
 * @param {readonly ('' | '!' | '^')[]} negations
 * @param {boolean} trailingGlobstar
 * @param {boolean} [extended]
 */
const glob = (negations, trailingGlobstar, extended = false) => fc.array(segment(negations, extended), { minLength: 1, maxLength: 4 })
  .filter((segs) => trailingGlobstar || segs.length === 1 || segs[segs.length - 1]?.kind !== 'globstar');

const bracketWord = fc.array(fc.constantFrom('a', 'b', 'c', '[', ']'), { minLength: 1, maxLength: 2 }).map((l) => l.join(''));

const dashWord = fc.array(fc.constantFrom('a', 'b', 'c', '-'), { minLength: 1, maxLength: 2 }).map((l) => l.join(''));
const richWord = fc.array(fc.constantFrom('a', 'b', 'c', '-', '[', ']'), { minLength: 1, maxLength: 2 }).map((l) => l.join(''));

/** @param {number} min @param {fc.Arbitrary<string>} segmentWord */
const pathOf = (min, segmentWord) => fc.array(segmentWord, { minLength: min, maxLength: 4 }).map((segs) => segs.join('/'));

/** @param {number} min @param {boolean} [brackets] path segments may hold `[` and `]` */
const path = (min, brackets = false) => fc.array(brackets ? bracketWord : word, { minLength: min, maxLength: 4 }).map((segs) => segs.join('/'));

test('P11: matchGlob agrees with the reference translation on the whole grammar', () => {
  fc.assert(
    fc.property(glob(['', '!', '^'], true, true), fc.oneof(path(0, true), pathOf(0, richWord)), (segments, p) => {
      const g = toGlob(segments);
      assert.equal(globProblem(g), null, g);
      assert.equal(matchGlob(p, g), reference(segments).test(p), `${JSON.stringify(p)} ~ ${g}`);
      assert.equal(matchGlob(p, g), globToRegExp(g).test(p), `regular expression: ${JSON.stringify(p)} ~ ${g}`);
    }),
    RUNS,
  );
});

test('P11: matchGlob agrees with picomatch 4.0.7 (dot: true), excluding a trailing /** (picomatch also matches the parent), the empty path (picomatch never matches it), [!…] (picomatch reads it as a class holding "!"; [^…] is kept) and a brace with one alternative (a group here, a literal in picomatch)', () => {
  fc.assert(
    fc.property(glob(['', '^'], false), fc.oneof(path(1), pathOf(1, dashWord)), (segments, p) => {
      const g = toGlob(segments);
      const expected = picomatch(g, { dot: true })(p);
      assert.equal(matchGlob(p, g), expected, `${JSON.stringify(p)} ~ ${g}`);
      assert.equal(reference(segments).test(p), expected, `reference: ${JSON.stringify(p)} ~ ${g}`);
    }),
    RUNS,
  );
});

test('P11: the excluded constructs differ as stated', () => {
  assert.equal(matchGlob('a', 'a/**'), false);
  assert.equal(picomatch('a/**', { dot: true })('a'), true);
  assert.equal(matchGlob('', '**'), true);
  assert.equal(picomatch('**', { dot: true })(''), false);
  assert.equal(matchGlob('b', '[!a]'), true);
  assert.equal(picomatch('[!a]', { dot: true })('b'), false);
  assert.equal(matchGlob('a', '{a}'), true);
  assert.equal(picomatch('{a}', { dot: true })('a'), false);
  assert.equal(picomatch('{a}', { dot: true })('{a}'), true);
});
