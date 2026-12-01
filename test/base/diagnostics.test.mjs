import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { EXIT_CANNOT_RUN, EXIT_FINDINGS, EXIT_OK, ToolError, escapeLine, formatDiagnostic, formatFinding } from '../../src/base/diagnostics.mjs';
import { valueText } from '../../src/base/diagnostics.mjs';

const ONE_LINE = /^\[[^\]]+\] .* — Instead: .*$/;
const BREAKS = /[\n\r\u2028\u2029]/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

const nasty = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.array(fc.constantFrom('\n', '\r', '\t', '\u2028', '\u2029', '\u0000', '\u001b', '\u007f', '\u0085', '\v', '\f', '\\', '[', ']', ' — Instead: ', 'a', ' ', 'é'), { maxLength: 20 }).map((a) => a.join('')),
);

test('exit codes', () => {
  assert.deepEqual([EXIT_OK, EXIT_FINDINGS, EXIT_CANNOT_RUN], [0, 1, 2]);
});

test('formatFinding gives the [ID] path[:line] message — Instead: fix line', () => {
  assert.equal(formatFinding({ guardrail: 'ARCH-UNIT', path: 'packages/x', message: 'is a member\nwithout a unit', instead: 'add a unit' }), '[ARCH-UNIT] packages/x is a member\\nwithout a unit — Instead: add a unit');
  assert.equal(formatFinding({ guardrail: 'S2-DEP-X', path: 'src/a.ts', line: 12, message: 'imports pg', instead: 'use the port' }), '[S2-DEP-X] src/a.ts:12 imports pg — Instead: use the port');
  assert.equal(formatFinding({ guardrail: 'S2-DEP-X', path: 'src/a.ts', line: null, message: 'imports pg', instead: '' }), '[S2-DEP-X] src/a.ts imports pg — Instead: -');
  assert.equal(formatFinding({ guardrail: '', path: '', message: '', instead: '' }), '[-] - — Instead: -');
  assert.equal(formatFinding({ guardrail: 'S2-DEP-X', path: 'a.ts', line: 0, message: 'm', instead: 'i' }), '[S2-DEP-X] a.ts m — Instead: i');
  assert.equal(formatFinding({ guardrail: 'S2-DEP-X', path: 'a.ts', line: 1, message: 'm', instead: 'i' }), '[S2-DEP-X] a.ts:1 m — Instead: i');
  assert.equal(formatFinding({ guardrail: 'S2-DEP-X', path: 'a.ts', line: 1.5, message: 'm', instead: 'i' }), '[S2-DEP-X] a.ts m — Instead: i');
  assert.equal(formatFinding({ guardrail: 'S2-DEP-X', path: 'a.ts', line: Infinity, message: 'm', instead: 'i' }), '[S2-DEP-X] a.ts m — Instead: i');
});

test('formatDiagnostic and escapeLine keep the behaviour of 0.1', () => {
  assert.equal(escapeLine('a\\b\n\r\t\u0001\u2028'), 'a\\\\b\\n\\r\\t\\u0001\\u2028');
  assert.equal(escapeLine('a\u202eb\u2066c\u2069d\u061ce\u200ef\u200fg\u202a\u202d\u2067\u2068'), 'a\\u202eb\\u2066c\\u2069d\\u061ce\\u200ef\\u200fg\\u202a\\u202d\\u2067\\u2068');
  assert.equal(escapeLine('\u200d\u2060 kept'), '\u200d\u2060 kept', 'joiners are no direction characters');
  assert.equal(formatDiagnostic('S2-USAGE', ' bad\nflag ', ''), '[S2-USAGE] bad\\nflag — Instead: -');
  assert.throws(() => formatDiagnostic('s2 usage', 'x', 'y'), TypeError);
  assert.throws(() => escapeLine(/** @type {any} */ (1)), TypeError);
});

test('ToolError carries code, message and instead, and its line is the diagnostic', () => {
  const err = new ToolError('S2-MODEL', 'policy.json is not canonical', 'run square2 generate');
  assert.ok(err instanceof Error);
  assert.equal(err.code, 'S2-MODEL');
  assert.equal(err.message, 'policy.json is not canonical');
  assert.equal(err.instead, 'run square2 generate');
  assert.equal(err.line, '[S2-MODEL] policy.json is not canonical — Instead: run square2 generate');
});

test('P14: formatFinding gives exactly one line whatever the fields hold', () => {
  fc.assert(
    fc.property(nasty, nasty, fc.option(fc.integer({ min: 1, max: 1e6 }), { nil: undefined }), nasty, nasty, (guardrail, path, line, message, instead) => {
      const out = formatFinding({ guardrail, path, line, message, instead });
      assert.doesNotMatch(out, BREAKS);
      assert.doesNotMatch(out, CONTROLS);
      assert.match(out, ONE_LINE);
    }),
    { numRuns: 1000 },
  );
});

test('P14: ToolError#line gives exactly one line whatever message and instead hold', () => {
  fc.assert(
    fc.property(fc.stringMatching(/^[A-Z0-9-]{1,20}$/), nasty, nasty, (code, message, instead) => {
      const out = new ToolError(code, message, instead).line;
      assert.doesNotMatch(out, BREAKS);
      assert.doesNotMatch(out, CONTROLS);
      assert.match(out, ONE_LINE);
    }),
    { numRuns: 1000 },
  );
});

test('valueText names every value without throwing', () => {
  const throwing = { toString() { throw new Error('no text'); } };
  /** @type {Array<[unknown, string, string]>} */
  const rows = [
    ['a"b', '"a\\"b"', 'a"b'],
    [7, '7', '7'],
    [-0.5, '-0.5', '-0.5'],
    [true, 'true', 'true'],
    [null, 'null', 'null'],
    [undefined, 'undefined', 'undefined'],
    [[1, 2], 'a list', 'a list'],
    [Object.create(null), 'an object', 'an object'],
    [throwing, 'an object', 'an object'],
    [() => 1, 'a function', 'a function'],
    [10n, 'a big integer', 'a big integer'],
    [Symbol('s'), 'a symbol', 'a symbol'],
  ];
  for (const [value, quoted, plain] of rows) {
    assert.equal(valueText(value), quoted);
    assert.equal(valueText(value, { quote: false }), plain);
  }
});
