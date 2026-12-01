import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { toolTreeSha256 } from '../../src/base/tool-tree.mjs';

const dirs = /** @type {string[]} */ ([]);
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/**
 * @param {Record<string, string | Buffer>} files
 * @returns {string}
 */
function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), 'square2-tool-tree-'));
  dirs.push(dir);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

/** @param {string | Buffer} x */
const sha = (x) => createHash('sha256').update(x).digest('hex');

test('the tree hash is sha256 of the sorted lines path NUL sha256(bytes) LF', () => {
  const dir = tree({ 'src/b.mjs': 'b\n', 'bin/square2.mjs': 'bin\n', 'LICENSE': 'MIT\n', '.square2-vendored': '' });
  const expected = sha(['.square2-vendored', 'LICENSE', 'bin/square2.mjs', 'src/b.mjs'].map((p) => `${p}\0${sha(p === '.square2-vendored' ? '' : p === 'LICENSE' ? 'MIT\n' : p === 'src/b.mjs' ? 'b\n' : 'bin\n')}\n`).join(''));
  assert.equal(toolTreeSha256(dir), expected);
});

test('a text file hashes with LF line ends; a binary file as it is', () => {
  assert.equal(toolTreeSha256(tree({ 'a.txt': 'one\r\ntwo\r\n' })), toolTreeSha256(tree({ 'a.txt': 'one\ntwo\n' })));
  assert.notEqual(toolTreeSha256(tree({ 'a.bin': Buffer.from([0, 13, 10]) })), toolTreeSha256(tree({ 'a.bin': Buffer.from([0, 10]) })));
});

test('a change of one byte, one name or one more file changes the hash', () => {
  const base = toolTreeSha256(tree({ 'src/a.mjs': 'a\n' }));
  assert.notEqual(toolTreeSha256(tree({ 'src/a.mjs': 'b\n' })), base);
  assert.notEqual(toolTreeSha256(tree({ 'src/c.mjs': 'a\n' })), base);
  assert.notEqual(toolTreeSha256(tree({ 'src/a.mjs': 'a\n', 'x': '' })), base);
});

test('a symbolic link in the copy is [S2-VENDOR]', () => {
  const dir = tree({ 'src/a.mjs': 'a\n' });
  symlinkSync('a.mjs', join(dir, 'src/link.mjs'));
  assert.throws(() => toolTreeSha256(dir), (err) => err instanceof ToolError && err.code === 'S2-VENDOR' && /symbolic link src\/link\.mjs/.test(err.message));
});

test('a copy of the tool that cannot be read is [S2-VENDOR] with the code and without a path', () => {
  const dir = tree({ 'src/a.mjs': 'a\n' });
  const missing = join(dir, 'missing');
  assert.throws(() => toolTreeSha256(missing), (err) => err instanceof ToolError && err.code === 'S2-VENDOR'
    && err.message === 'the copy of the tool cannot be read (ENOENT)' && !err.line.includes(dir));
});

test('a file of the copy that cannot be read is [S2-VENDOR]', { skip: process.getuid?.() === 0 ? 'the super user reads every file' : false }, () => {
  const dir = tree({ 'src/a.mjs': 'a\n' });
  chmodSync(join(dir, 'src/a.mjs'), 0o000);
  assert.throws(() => toolTreeSha256(dir), (err) => err instanceof ToolError && err.code === 'S2-VENDOR' && /cannot be read \(EACCES\)/.test(err.message) && !err.line.includes(dir));
});

test('only an error of the operating system is [S2-VENDOR]; a wrong call keeps its own error', () => {
  assert.throws(() => toolTreeSha256(/** @type {any} */ (42)), (err) => err instanceof TypeError && !(err instanceof ToolError) && /** @type {any} */ (err).code === 'ERR_INVALID_ARG_TYPE');
});
