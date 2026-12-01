import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toolTreeSha256 } from '../../src/base/tool-tree.mjs';
import { cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';
import { headOf, judge, shown } from '../support/judge-fixture.mjs';

after(cleanup);

/** @returns {string} a small copy of a tool to run the judge as, whose tree hash is not f…f */
function toolCopy() {
  const dir = join(tempDir(), 'copy');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'main.mjs'), 'export const version = 1;\n');
  return dir;
}

/** A lock of a tool whose tree is not the running copy. */
const OTHER_LOCK = { version: '0.1.2', commit: 'a'.repeat(40), tree_sha256: 'f'.repeat(64) };

test('a base without a model is an adoption before any vendor check, also when it holds the lock of another tool', async () => {
  const repo = createRepo();
  const withModel = headOf(repo);
  repo.remove('.square2');
  repo.put('.square2/lock.json', `${JSON.stringify(OTHER_LOCK, null, 2)}\n`);
  const base = repo.commit('an older tool, no model');
  repo.git(['checkout', withModel, '--', '.square2']);
  repo.commit('adopt');
  const result = await judge(repo, base, { toolRoot: toolCopy() });
  assert.equal(result.exitCode, 0, shown(result));
  assert.match(result.stdout, /^\[S2-ADOPTION\] /m);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /S2-VENDOR/);
  assert.equal(result.policy?.adoption, true);
});

test('a base with a model and the lock of another tool is still S2-VENDOR, exit 2', async () => {
  const repo = createRepo((m) => { m.lock = OTHER_LOCK; });
  const base = headOf(repo);
  repo.put('src/more.ts', 'export const more = 1;\n');
  repo.commit('a change');
  const copy = toolCopy();
  const result = await judge(repo, base, { toolRoot: copy });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, new RegExp(`^\\[S2-VENDOR\\] the running copy of the tool has the tree hash ${toolTreeSha256(copy)}, but`, 'm'));
  assert.match(result.stderr, /^\[S2-VENDOR\] the running copy of the tool has the tree hash [0-9a-f]{64}, but \.square2\/lock\.json of the base names f{64} /m);
});
