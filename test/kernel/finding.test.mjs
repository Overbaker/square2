import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fingerprint, sha256Hex } from '../../src/base/fingerprint.mjs';
import { compareFindings, finalizeFindings } from '../../src/kernel/finding.mjs';
import { guardrail, permute } from '../support/kernel-fixture.mjs';

const G = [guardrail('S2-DEP-VENDOR', 'enforce', 'use the platform adapters'), guardrail('S2-NEW-RULE', 'observe', '')];

test('fingerprint, normalised path and subject, instead of the guardrail', () => {
  const [f] = finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path: './apps\\x.ts', subject: '  pg   x ', line: 3, message: 'imports pg' }], G);
  assert.deepEqual(f, {
    guardrail: 'S2-DEP-VENDOR',
    path: 'apps/x.ts',
    subject: 'pg x',
    line: 3,
    message: 'imports pg',
    instead: 'use the platform adapters',
    fingerprint: fingerprint('S2-DEP-VENDOR', 'apps/x.ts', 'pg x'),
    occurrence: 0,
  });
  assert.equal(f.fingerprint, sha256Hex('S2-DEP-VENDOR\0apps/x.ts\0pg x'));
});

test('own instead wins, else the guardrail, else empty; message defaults to empty', () => {
  const out = finalizeFindings([
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'a', instead: 'do this' },
    { guardrail: 'S2-DEP-VENDOR', path: 'b.ts', subject: 'b' },
    { guardrail: 'S2-NEW-RULE', path: 'c.ts', subject: 'c' },
  ], G);
  assert.deepEqual(out.map((f) => f.instead), ['do this', 'use the platform adapters', '']);
  assert.deepEqual(out.map((f) => f.message), ['', '', '']);
  assert.deepEqual(out.map((f) => f.line), [null, null, null]);
});

test('Line moved: the fingerprint does not depend on the line', () => {
  const at = (/** @type {number} */ line) => finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path: 'apps/x.ts', subject: 'pg', line }], G)[0];
  assert.equal(at(3).fingerprint, at(13).fingerprint);
  assert.equal(at(13).line, 13);
});

test('equal fingerprints get occurrence indexes in the order of their lines', () => {
  const raw = [
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'pg', line: 9 },
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'pg' },
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'pg', line: 3 },
  ];
  const out = finalizeFindings(raw, G);
  assert.deepEqual(out.map((f) => [f.line, f.occurrence]), [[3, 0], [9, 1], [null, 2]]);
  assert.deepEqual(finalizeFindings(permute(raw, [2, 0, 1]), G), out);
});

test('line is a whole number of 1 or more, or null', () => {
  const lines = [0, -1, 1.5, Number.NaN, '4', 7];
  const out = finalizeFindings(lines.map((line, i) => ({ guardrail: 'S2-DEP-VENDOR', path: `f${i}.ts`, subject: 's', line: /** @type {any} */ (line) })), G);
  assert.deepEqual(out.map((f) => f.line), [null, null, null, null, null, 7]);
});

test('Message with a newline: message and instead are one line', () => {
  const [f] = finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 's', message: 'first\n  second\r\nthird\u2028fourth', instead: 'a\nb' }], G);
  assert.equal(f.message, 'first second third fourth');
  assert.equal(f.instead, 'a b');
});

test('the path "." names the repository, and only the text "."', () => {
  const [f] = finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path: '.', subject: 'lock' }], G);
  assert.equal(f.path, '.');
  assert.equal(f.fingerprint, sha256Hex('S2-DEP-VENDOR\0.\0lock'));
  assert.equal(f.fingerprint, fingerprint('S2-DEP-VENDOR', '.', 'lock'));
  const [dots] = finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path: '...', subject: 's' }], G);
  assert.equal(dots.path, '...');
  for (const path of ['/.', '//./.', '\\.', '..', '../..', './..', './', './.']) {
    assert.throws(() => finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path, subject: 's' }], G),
      (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED', JSON.stringify(path));
  }
});

test('an unknown guardrail, a bad path or subject is S2-ENGINE-FAILED', () => {
  const bad = [
    { guardrail: 'S2-OTHER-X', path: 'a.ts', subject: 's' },
    { guardrail: 'S2-DEP-VENDOR', path: '/etc/passwd', subject: 's' },
    { guardrail: 'S2-DEP-VENDOR', path: 'a/../../b', subject: 's' },
    { guardrail: 'S2-DEP-VENDOR', path: '..', subject: 's' },
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'x\u0000y' },
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 7 },
    null,
  ];
  for (const raw of bad) {
    assert.throws(() => finalizeFindings([/** @type {any} */ (raw)], G), (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED', JSON.stringify(raw));
  }
  assert.throws(() => finalizeFindings(/** @type {any} */ ('x'), G), ToolError);
});

test('the result is sorted by guardrail, path, line, subject', () => {
  const raw = [
    { guardrail: 'S2-NEW-RULE', path: 'a.ts', subject: 'a', line: 1 },
    { guardrail: 'S2-DEP-VENDOR', path: 'b.ts', subject: 'a', line: 1 },
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'b', line: 2 },
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'z', line: 1 },
    { guardrail: 'S2-DEP-VENDOR', path: 'a.ts', subject: 'a', line: 2 },
  ];
  const out = finalizeFindings(raw, G);
  assert.deepEqual(out.map((f) => `${f.guardrail} ${f.path} ${f.line} ${f.subject}`), [
    'S2-DEP-VENDOR a.ts 1 z',
    'S2-DEP-VENDOR a.ts 2 a',
    'S2-DEP-VENDOR a.ts 2 b',
    'S2-DEP-VENDOR b.ts 1 a',
    'S2-NEW-RULE a.ts 1 a',
  ]);
  for (let i = 1; i < out.length; i++) assert.ok(compareFindings(out[i - 1], out[i]) < 0);
});

test('a control character in the path is S2-ENGINE-FAILED', () => {
  assert.throws(() => finalizeFindings([{ guardrail: 'S2-DEP-VENDOR', path: 'a\u0000b.ts', subject: 'pg' }], G),
    (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED');
});
