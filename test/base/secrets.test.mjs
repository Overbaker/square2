import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksSecret, normalizeForSecrets } from '../../src/base/secrets.mjs';

test('credential shapes are secrets; ordinary text is not', () => {
  for (const secret of ['ghp_' + 'a'.repeat(36), 'AKIA' + 'A'.repeat(16), '-----BEGIN RSA PRIVATE KEY-----', 'sk-' + 'a'.repeat(30), 'api_key = "' + 'a'.repeat(30) + '"']) {
    assert.equal(looksSecret(secret), true, secret);
  }
  assert.equal(looksSecret('a normal sentence about tokens'), false);
  for (const shape of ['0123456789abcdef0123456789abcdef', 'A'.repeat(52) + '1'.repeat(32)]) assert.equal(looksSecret(`key ${shape}`), true, shape);
});

test('a bare 32-hex is a trace id or MD5; near key, secret, token or api it is a secret', () => {
  const md5 = '9e107d9d372bb6826bd81d3542a419d6';
  assert.equal(looksSecret(`trace ${md5} in the log`), false);
  assert.equal(looksSecret(`the api key is ${md5}`), true);
  assert.equal(looksSecret(`${md5} was the secret`), true);
  assert.equal(looksSecret(`an ordinary sentence with a trace id ${md5}`), false);
  for (const prose of ['the password: must be rotated regularly by the operators', 'the token: is not configured anywhere in this file', 'see the skip-list and the gh_pages branch']) {
    assert.equal(looksSecret(prose), false, prose);
  }
});

test('the check sees through NFKC, zero-width, format and control characters and separators', () => {
  const ghp = 'ghp_' + 'a1B2c3D4'.repeat(5);
  const bypasses = [
    ghp.slice(0, 2) + '​' + ghp.slice(2),
    ghp.split('').join('‍'),
    ghp.replace('_', '­_'),
    '﻿' + ghp.slice(0, 10) + '⁠' + ghp.slice(10),
    ghp.normalize('NFKC').replace(/[A-Za-z0-9_]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)),
    'AKIA' + '‌' + 'ABCDEFGHIJKLMNOP',
    'sk-' + 'x'.repeat(12) + ' ' + 'y'.repeat(12),
    `api_key = "${'k'.repeat(12)}‎${'k'.repeat(14)}"`,
    `the to​ken is ${'0123456789abcdef'.repeat(2)}`,
    'xox' + 'b-' + '1234567890-abc'.replace(/(.)/g, '$1\u0007'),
  ];
  for (const b of bypasses) assert.equal(looksSecret(b), true, JSON.stringify(b));
});

test('normalizeForSecrets: NFKC, breaks and tabs become spaces, control and format characters go', () => {
  assert.equal(normalizeForSecrets('a\tb\nc\r\nd\ve\ff'), 'a b c  d e f');
  assert.equal(normalizeForSecrets('to​k‍e­n﻿⁠\u0007'), 'token');
  assert.equal(normalizeForSecrets('ａｂ'), 'ab');
  assert.equal(normalizeForSecrets('ﬁ'), 'fi');
});
