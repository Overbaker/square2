import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isOsError } from '../../src/base/process.mjs';

test('isOsError: an error of the operating system has a numeric errno and a text code', () => {
  /** @type {unknown} */
  let real = null;
  try {
    readFileSync('/no/such/square2/file');
  } catch (err) {
    real = err;
  }
  assert.equal(isOsError(real), true);
  assert.equal(isOsError(Object.assign(new Error('spawn EACCES'), { code: 'EACCES', errno: -13 })), true);
  for (const other of [
    Object.assign(new Error('the list is empty'), { code: 'EMPTY' }),
    Object.assign(new Error('expired'), { code: 'EXPIRED' }),
    Object.assign(new TypeError('bad argument'), { code: 'ERR_INVALID_ARG_TYPE' }),
    Object.assign(new Error('number code'), { code: 5, errno: 5 }),
    { code: 'ENOENT', errno: -2 },
    new Error('plain'),
    null,
    'ENOENT',
  ]) assert.equal(isOsError(other), false, String(/** @type {any} */ (other)?.code ?? other));
});
