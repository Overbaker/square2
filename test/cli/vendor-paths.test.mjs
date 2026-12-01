import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyVendor } from '../../src/cli/vendor.mjs';
import { bin, shown, simpleRepo, toolSource } from '../support/cli-fixture.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const TOOL = 'tools/square2';

/** @param {string} [path] */
function consumer(path = TOOL) {
  return simpleRepo((m) => { m.policy.vendored_path = path; });
}

/**
 * @param {string} dir
 * @returns {string[]} every entry below the directory with its size
 */
function contents(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => `${join(e.parentPath, e.name).slice(dir.length)} ${e.isFile() ? readFileSync(join(e.parentPath, e.name)).length : 'dir'}`)
    .sort();
}

test('vendor: a directory on the way that is a symbolic link out of the repository is S2-VENDOR, and nothing outside is removed or written', () => {
  const { src } = toolSource();
  const repo = consumer();
  const outside = tempDir('square2-vendor-outside-');
  mkdirSync(join(outside, 'square2'));
  writeFileSync(join(outside, 'square2', 'keep.txt'), 'not the tool\n');
  symlinkSync(outside, join(repo.root, 'tools'));
  const before = contents(outside);
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] the vendored path tools\/square2 is not a plain directory of the repository: tools is a symbolic link; nothing was written — Instead: /);
  assert.deepEqual(contents(outside), before);
  assert.equal(existsSync(join(repo.root, '.square2', 'lock.json')), false);
  assert.ok(!r.stdout.includes(outside));
});

test('vendor: a file on the way is S2-VENDOR', () => {
  const { src } = toolSource();
  const repo = consumer();
  writeFileSync(join(repo.root, 'tools'), 'a file\n');
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] .*: tools is no directory; nothing was written/);
  assert.equal(readFileSync(join(repo.root, 'tools'), 'utf8'), 'a file\n');
});

test('verifyVendor: a vendored directory replaced by a link to another valid copy, or below a linked directory, is tampered', () => {
  const { src } = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const dir = join(repo.root, '.square2');
  const copy = join(tempDir('square2-vendor-copy-'), 'square2');
  cpSync(join(repo.root, TOOL), copy, { recursive: true });
  renameSync(join(repo.root, TOOL), join(repo.root, 'tools', 'moved'));
  symlinkSync(copy, join(repo.root, TOOL));
  const linked = verifyVendor({ root: repo.root, dir }, join(repo.root, '..'));
  assert.equal(linked.status, 'tampered');
  assert.match(/** @type {any} */ (linked).line, /^\[S2-VENDOR\] the vendored path tools\/square2 is not a plain directory of the repository: tools\/square2 is a symbolic link/);
  const viaBin = bin(['check'], { cwd: repo.root });
  assert.equal(viaBin.code, 2, shown(viaBin));
  assert.match(viaBin.stdout, /^\[S2-VENDOR\] the vendored path tools\/square2 is not a plain directory/);
  const other = tempDir('square2-vendor-parent-');
  const repo2 = consumer();
  writeFileSync(join(repo2.root, '.square2', 'lock.json'), readFileSync(join(dir, 'lock.json')));
  mkdirSync(join(other, 'x', 'square2'), { recursive: true });
  cpSync(copy, join(other, 'x', 'square2'), { recursive: true });
  symlinkSync(join(other, 'x'), join(repo2.root, 'tools'));
  const above = verifyVendor({ root: repo2.root, dir: join(repo2.root, '.square2') }, join(repo2.root, '..'));
  assert.equal(above.status, 'tampered');
  assert.match(/** @type {any} */ (above).line, /: tools is a symbolic link/);
});

test('the first part of the vendored path is compared with .git and .square2 without case', () => {
  const { src } = toolSource();
  for (const path of ['.GIT/square2', '.Square2/tool', '.git/x']) {
    const repo = consumer(path);
    const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
    assert.equal(r.code, 2, `${path}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-MODEL\] \.square2\/policy\.json names the vendored path .* which is not a normalised repository path outside \.git and \.square2/);
    assert.equal(existsSync(join(repo.root, path)), false, path);
    writeFileSync(join(repo.root, '.square2', 'lock.json'), JSON.stringify({ version: 'v', commit: 'c', tree_sha256: 'x' }));
    const res = verifyVendor({ root: repo.root, dir: join(repo.root, '.square2') }, join(repo.root, '..'));
    assert.match(/** @type {any} */ (res).line, /is not a normalised repository path/, path);
  }
});

test('vendor: a target that holds files and no earlier copy is S2-VENDOR, and nothing is removed', () => {
  const { src } = toolSource();
  const repo = consumer();
  mkdirSync(join(repo.root, TOOL), { recursive: true });
  writeFileSync(join(repo.root, TOOL, 'notes.md'), 'mine\n');
  const r = bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] tools\/square2 holds files and no earlier copy of the tool \(no \.square2-vendored\); nothing was removed/);
  assert.deepEqual(readdirSync(join(repo.root, TOOL)), ['notes.md']);
  const empty = consumer();
  mkdirSync(join(empty.root, TOOL), { recursive: true });
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: empty.root }).code, 0, 'an empty directory takes the copy');
});

test('vendor: a failure half way keeps the old copy and the old lock, and leaves no new directory', () => {
  const good = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', good.src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const lock = readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8');
  const before = contents(join(repo.root, TOOL));
  const broken = toolSource({ version: '9.9.9', extra: (src) => symlinkSync('../nowhere', join(src, 'src', 'zz-dangling')) });
  const r = bin(['vendor', '--from', broken.src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] cannot copy src\/zz-dangling/);
  assert.equal(readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8'), lock);
  assert.deepEqual(contents(join(repo.root, TOOL)), before);
  assert.deepEqual(readdirSync(join(repo.root, 'tools')), ['square2'], 'no new or old directory is left beside it');
  assert.equal(bin(['check'], { cwd: repo.root }).code, 0, 'the old copy still passes its lock');
});

test('vendor: a lock that cannot be written keeps the old copy and the old lock', () => {
  const good = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', good.src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const lock = readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8');
  const before = contents(join(repo.root, TOOL));
  const next = toolSource({ version: '9.9.9' });
  const blocked = join(repo.root, '.square2', 'lock.json');
  renameSync(blocked, `${blocked}.saved`);
  mkdirSync(blocked);
  const r = bin(['vendor', '--from', next.src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-VENDOR\] cannot write the copy of the tool or its lock \(E[A-Z]+\); the old copy and the old lock stay/);
  assert.deepEqual(contents(join(repo.root, TOOL)), before);
  assert.deepEqual(readdirSync(join(repo.root, 'tools')), ['square2']);
  assert.deepEqual(readdirSync(blocked), []);
  assert.equal(readFileSync(`${blocked}.saved`, 'utf8'), lock);
});
