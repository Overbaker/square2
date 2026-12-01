import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { FingerprintInputError, PathError, fingerprint, normalizeSubject, sha256Hex, toPosixPath } from '../../src/base/fingerprint.mjs';

const RUNS = { numRuns: 250 };
const RULE = 'S2-TOY-USE';

const word = fc.stringMatching(/^[a-z@/.-]{1,8}$/);
const subjectWords = fc.array(word, { minLength: 1, maxLength: 3 });
const ws = fc.stringMatching(/^[ \t\n]{1,4}$/);

test('the formula is sha256(id NUL path NUL subject)', () => {
  assert.equal(fingerprint('S2-A-B', 'src/a.ts', 'pg'), '38df6f0146579dbef041fcb807457a820470b85746167400cfae00f2d3fb1b7c');
  assert.equal(fingerprint.length, 3);
  const direct = (/** @type {string} */ text) => createHash('sha256').update(text, 'utf8').digest('hex');
  assert.equal(fingerprint('S2-A-B', 'src/a.ts', 'pg'), direct('S2-A-B\0src/a.ts\0pg'));
  assert.equal(fingerprint('S2-X-Y', './dir//caf\u00e9.ts', '  two \t words '), direct('S2-X-Y\0dir/caf\u00e9.ts\0two words'));
  assert.equal(fingerprint('S2-A-B', 'src/a.ts', 'pg'), sha256Hex('S2-A-B\0src/a.ts\0pg'));
  assert.equal(fingerprint('S2-A-B', './src//a.ts', '  pg \t'), sha256Hex('S2-A-B\0src/a.ts\0pg'));
});

test('P12: the fingerprint ignores the line number and white space', () => {
  fc.assert(
    fc.property(subjectWords, fc.array(ws, { minLength: 1, maxLength: 8 }), fc.integer({ min: 1, max: 10_000 }), fc.integer({ min: 1, max: 10_000 }), (words, spaces, line1, line2) => {
      let k = 0;
      const sp = () => spaces[k++ % spaces.length];
      const plain = words.join(' ');
      const spaced = `${sp()}${words.join(sp())}${sp()}`;
      const at = (/** @type {number} */ line) => ({ guardrail: RULE, path: 'src/a.ts', subject: plain, line });
      const a = at(line1);
      const b = at(line2);
      assert.equal(fingerprint(a.guardrail, a.path, a.subject), fingerprint(b.guardrail, b.path, b.subject));
      assert.equal(fingerprint(RULE, 'src/a.ts', spaced), fingerprint(RULE, 'src/a.ts', plain));
      assert.equal(normalizeSubject(spaced), plain);
    }),
    RUNS,
  );
});

test('P12: the fingerprint changes with the subject', () => {
  fc.assert(
    fc.property(subjectWords, subjectWords, (s1, s2) => {
      const a = s1.join(' ');
      const b = s2.join(' ');
      fc.pre(a !== b);
      assert.notEqual(fingerprint(RULE, 'src/a.ts', a), fingerprint(RULE, 'src/a.ts', b));
    }),
    RUNS,
  );
});

test('P12: the id and the path participate in the fingerprint', () => {
  fc.assert(
    fc.property(word, word, fc.string(), (p1, p2, subject) => {
      /** @param {string} p */
      const ok = (p) => { try { return toPosixPath(p); } catch { return null; } };
      fc.pre(ok(p1) !== null && ok(p2) !== null && ok(p1) !== ok(p2));
      let fp;
      try {
        fp = fingerprint(RULE, p1, subject);
      } catch (err) {
        assert.ok(err instanceof FingerprintInputError);
        return;
      }
      assert.notEqual(fp, fingerprint(RULE, p2, subject));
      assert.notEqual(fp, fingerprint('S2-TOY-OTHER', p1, subject));
    }),
    RUNS,
  );
});

test('NFC normalization of paths and subjects', () => {
  assert.equal(fingerprint('S2-A-B', 'caf\u00e9.ts', 'x\u00e9'), fingerprint('S2-A-B', 'cafe\u0301.ts', 'xe\u0301'));
  assert.equal(toPosixPath('./dir//cafe\u0301.ts'), 'dir/caf\u00e9.ts');
  assert.equal(normalizeSubject('e\u0301'), '\u00e9');
});

for (const bad of ['/etc/passwd', 'C:\\x\\y.ts', 'c:/y.ts', 'a/../b.ts', '..', '\\\\server\\share', '']) {
  test(`path ${JSON.stringify(bad)} is rejected with PathError`, () => {
    assert.throws(() => toPosixPath(bad), PathError);
    assert.throws(() => fingerprint('S2-A-B', bad, 's'), PathError);
  });
}

test('toPosixPath rejects drive paths hidden behind ./', () => {
  for (const p of ['./C:/x', '.\\C:\\x', './/C:', '././d:/y', './/x/../y']) assert.throws(() => toPosixPath(p), PathError, p);
  assert.equal(toPosixPath('.//x'), 'x');
  assert.equal(toPosixPath('a/C:/x'), 'a/C:/x');
});

test('toPosixPath is idempotent on its outputs', () => {
  const part = fc.constantFrom('.', '/', '\\', 'a', 'b', 'C:', 'z:', '..', '...', ' ', 'é', 'e\u0301', '//', './');
  fc.assert(
    fc.property(fc.array(part, { maxLength: 8 }), (parts) => {
      let out;
      try {
        out = toPosixPath(parts.join(''));
      } catch (err) {
        assert.ok(err instanceof PathError);
        return;
      }
      assert.equal(toPosixPath(out), out);
      assert.ok(!out.startsWith('/') && !/^[A-Za-z]:/.test(out) && !out.split('/').includes('..'));
    }),
    { numRuns: 1000 },
  );
});

test('fingerprint rejects C0 control characters in id, path and subject', () => {
  assert.throws(() => fingerprint('S2-A\u0000-B', 'a.ts', 's'), FingerprintInputError);
  assert.throws(() => fingerprint('S2-A-B', 'a\u0000.ts', 's'), FingerprintInputError);
  assert.throws(() => fingerprint('S2-A-B', 'a.ts', 's\u0000'), FingerprintInputError);
  assert.throws(() => fingerprint('S2-A-B', 'a.ts', 'x\u001fy'), FingerprintInputError);
  assert.match(fingerprint('S2-A-B', 'a.ts', 'tab\tand\nnewline are whitespace'), /^[0-9a-f]{64}$/);
});

test('the repository path "." has a pinned fingerprint; toPosixPath still refuses it', async () => {
  const { REPOSITORY_PATH, findingPath } = await import('../../src/base/fingerprint.mjs');
  assert.equal(REPOSITORY_PATH, '.');
  assert.equal(fingerprint('S2-A-B', '.', 'pg'), 'ff3696a168063386b796a1fd88b1d1f20e60a5e0d03d97ea34a70141efe3969e');
  assert.equal(fingerprint('S2-A-B', '.', '  pg '), sha256Hex('S2-A-B\0.\0pg'));
  assert.throws(() => toPosixPath('.'), PathError);
  assert.equal(findingPath('.'), '.');
  assert.equal(findingPath('./src//a.ts'), 'src/a.ts');
  assert.equal(findingPath('...'), '...');
  for (const p of ['./', './.', '/.', '//./.', '\\.', '..', '../..', './..', '']) {
    assert.throws(() => findingPath(p), PathError, JSON.stringify(p));
    assert.throws(() => fingerprint('S2-A-B', p, 'pg'), PathError, JSON.stringify(p));
  }
  assert.equal(fingerprint('S2-A-B', 'src/a.ts', 'pg'), '38df6f0146579dbef041fcb807457a820470b85746167400cfae00f2d3fb1b7c');
});

test('sha256Hex matches the known vectors and node:crypto for strings and bytes', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256Hex(new Uint8Array([0x61, 0x62, 0x63])), sha256Hex('abc'));
  for (const s of ['', 'abc', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(64), 'x'.repeat(200), 'é😀\u0000', 'héllo 😀 \u0000 z', '\ud800']) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'), JSON.stringify(s));
  }
  assert.equal(fingerprint('R-1', './a\\b.ts', '  x   y '), sha256Hex('R-1\u0000a/b.ts\u0000x y'));
});
