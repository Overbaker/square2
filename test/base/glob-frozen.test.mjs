import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globToRegExp } from '../../src/base/glob.mjs';

test('globToRegExp: the expression is frozen, and a caller that tries to rewrite it does not change it for the next caller', () => {
  const re = globToRegExp('src/**/*.ts');
  assert.ok(Object.isFrozen(re));
  assert.equal(re.test('src/a/b.ts'), true);
  assert.equal(re.exec('src/a.ts')?.[0], 'src/a.ts');
  assert.throws(() => { re.compile('^.*$'); }, TypeError);
  const next = globToRegExp('src/**/*.ts');
  assert.equal(next.source, '^src\\/(?:[\\s\\S]*\\/)?[^/]*\\.ts$');
  assert.equal(next.test('lib/a.ts'), false);
  assert.equal(next.test('src/a/b.ts'), true);
});
