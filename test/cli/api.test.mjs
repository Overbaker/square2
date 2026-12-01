import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as api from '../../src/api.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { matchAny, matchGlob } from '../../src/base/glob.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { REPO, bin, simpleRepo, toolSource } from '../support/cli-fixture.mjs';
import { TODAY, cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

/** The public module: exactly these four names. */
const PINNED = ['fingerprint', 'loadModel', 'matchAny', 'matchGlob'];

/**
 * @param {string} file
 * @returns {Promise<string[]>} the sorted names that a module exports
 */
async function exportsOf(file) {
  return Object.keys(await import(pathToFileURL(file).href)).sort();
}

test('the public module exports exactly loadModel, matchGlob, matchAny and fingerprint', async () => {
  assert.deepEqual(Object.keys(api).sort(), PINNED);
  assert.deepEqual(await exportsOf(join(REPO, 'src', 'api.mjs')), PINNED);
  assert.equal(api.loadModel, loadModel);
  assert.equal(api.matchGlob, matchGlob);
  assert.equal(api.matchAny, matchAny);
  assert.equal(api.fingerprint, fingerprint);
});

test('Export added: a fifth name in the public module breaks the pinned list', async () => {
  const dir = tempDir('square2-api-');
  const text = readFileSync(join(REPO, 'src', 'api.mjs'), 'utf8').replaceAll("from './", `from '${pathToFileURL(join(REPO, 'src')).href}/`);
  const file = join(dir, 'api.mjs');
  writeFileSync(file, `${text}export { VERSION } from '${pathToFileURL(join(REPO, 'src', 'base', 'version.mjs')).href}';\n`);
  assert.notDeepEqual(await exportsOf(file), PINNED);
});

test('a consumer imports the public module by its path inside the vendored copy', async () => {
  const { src } = toolSource();
  const repo = simpleRepo((m) => { m.policy.vendored_path = 'tools/square2'; });
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const vendoredApi = await import(pathToFileURL(join(repo.root, 'tools', 'square2', 'src', 'api.mjs')).href);
  assert.deepEqual(Object.keys(vendoredApi).sort(), PINNED);
  const model = await vendoredApi.loadModel(repo.root, { today: TODAY });
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(model.guardrails.map((/** @type {{ id: string }} */ g) => g.id), ['S2-NO-VENDOR', 'S2-TESTS-RUN']);
  assert.equal(vendoredApi.matchGlob('src/a/b.ts', 'src/**'), true);
  assert.equal(vendoredApi.matchAny('docs/x.md', ['src/**', 'docs/*.md']), true);
  assert.equal(vendoredApi.fingerprint('S2-NO-VENDOR', 'src/a.ts', 'vendor'), fingerprint('S2-NO-VENDOR', 'src/a.ts', 'vendor'));
});
