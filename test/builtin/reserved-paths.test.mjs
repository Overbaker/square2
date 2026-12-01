import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { check as reserved } from '../../src/checks/builtin/reserved.mjs';
import { LAYOUT } from '../support/model-fixture.mjs';
import { cleanup, contextFor, evidenceRepo, toolErrorOf } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-RESERVED';

function editions() {
  return evidenceRepo((m) => {
    m.architecture.reserved = [{
      id: 'edition',
      dir: 'editions',
      pattern: '^([a-z]+)-([0-9]{3,4})[.]txt$',
      unique_prefix: 2,
      strict: true,
      feeds: 'the edition loader',
      why: 'editions are installed in order',
      decided_by: LAYOUT,
    }];
    m.files['editions/book-999.txt'] = 'installed\n';
  });
}

/**
 * The findings of the check after `change` altered the loaded tree.
 * @param {(root: string) => void} change
 */
async function afterChange(change) {
  const repo = editions();
  const ctx = await contextFor(repo, [ID]);
  change(repo.root);
  const { findings } = await reserved.check(ctx);
  for (const f of findings) {
    assert.ok(!String(f.message).includes(repo.root), f.message);
    assert.ok(!String(f.instead).includes(repo.root), f.instead);
  }
  return findings.map((f) => [f.path, f.subject, f.message]);
}

/**
 * Run `work` while readdirSync of the reserved directory throws `error`.
 * @template T
 * @param {Error} error
 * @param {() => Promise<T>} work
 */
async function withFailingReaddir(error, work) {
  const original = fs.readdirSync;
  fs.readdirSync = /** @type {any} */ ((/** @type {any} */ path, /** @type {any} */ ...rest) => {
    if (String(path).endsWith('/editions')) throw error;
    return /** @type {any} */ (original)(path, ...rest);
  });
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  }
}

/**
 * @param {string} code
 * @param {number} errno
 */
const osError = (code, errno) => Object.assign(new Error(`${code}: failed, scandir '/somewhere/editions'`), { code, errno });

const UNREADABLE = 'reserved edition: directory cannot be read';

test('a reserved directory that is gone, no directory or a link is a finding with a fixed text and the code', async () => {
  assert.deepEqual(await afterChange((root) => rmSync(join(root, 'editions'), { recursive: true })), [['editions', UNREADABLE, 'reserved/edition: cannot read directory (ENOENT)']]);
  assert.deepEqual(await afterChange((root) => {
    rmSync(join(root, 'editions'), { recursive: true });
    writeFileSync(join(root, 'editions'), 'a file\n');
  }), [['editions', UNREADABLE, 'reserved/edition: cannot read directory (ENOTDIR)']]);
  assert.deepEqual(await afterChange((root) => {
    renameSync(join(root, 'editions'), join(root, 'editions-real'));
    symlinkSync('editions-real', join(root, 'editions'));
  }), [['editions', UNREADABLE, 'reserved/edition: cannot read directory (symbolic link)']]);
});

test('a reserved directory without read permission is [S2-TOOL]', async () => {
  const repo = editions();
  const ctx = await contextFor(repo, [ID]);
  const err = await withFailingReaddir(osError('EACCES', -13), () => toolErrorOf(() => reserved.check(ctx)));
  assert.equal(err.code, 'S2-TOOL');
  assert.equal(err.message, 'cannot read the reserved directory editions (EACCES)');
  assert.ok(!err.message.includes(repo.root));
});

test('another error of the operating system is [S2-TOOL] naming the repository path; any other error is not caught', async () => {
  const repo = editions();
  const ctx = await contextFor(repo, [ID]);
  const err = await withFailingReaddir(osError('EIO', -5), () => toolErrorOf(() => reserved.check(ctx)));
  assert.equal(err.code, 'S2-TOOL');
  assert.equal(err.message, 'cannot read the reserved directory editions (EIO)');
  assert.ok(!err.message.includes(repo.root));
  await withFailingReaddir(new TypeError('a bug'), () => assert.rejects(reserved.check(ctx), (e) => e instanceof TypeError && !(e instanceof ToolError)));
});
