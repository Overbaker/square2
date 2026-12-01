import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as api from '../../src/api.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { globToRegExp, matchAny, matchGlob } from '../../src/base/glob.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { REPO, bin, simpleRepo, toolSource } from '../support/cli-fixture.mjs';
import { TODAY, cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

/** The public module: exactly these five names. */
const PINNED = ['fingerprint', 'globToRegExp', 'loadModel', 'matchAny', 'matchGlob'];

/**
 * @param {string} file
 * @returns {Promise<string[]>} the sorted names that a module exports
 */
async function exportsOf(file) {
  return Object.keys(await import(pathToFileURL(file).href)).sort();
}

test('the public module exports exactly loadModel, matchGlob, matchAny, fingerprint and globToRegExp', async () => {
  assert.deepEqual(Object.keys(api).sort(), PINNED);
  assert.deepEqual(await exportsOf(join(REPO, 'src', 'api.mjs')), PINNED);
  assert.equal(api.loadModel, loadModel);
  assert.equal(api.matchGlob, matchGlob);
  assert.equal(api.matchAny, matchAny);
  assert.equal(api.fingerprint, fingerprint);
  assert.equal(api.globToRegExp, globToRegExp);
});

test('Export added: a sixth name in the public module breaks the pinned list', async () => {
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

/** Globs of the dialect: braces, classes, `**`, `*`, `?`, a literal dot, a leading `./`. */
const GLOBS = ['src/**', 'src/**/*.ts', '**/*.{ts,tsx}', 'src/*.mjs', 'src/?.js', 'docs/[a-c]*.md', 'docs/[!a-c]*.md', 'lib/[0-9]+.sql',
  'packages/*/src/**', '{src,test}/**/index.{js,mjs}', 'a.b', '**/.env', './src/a.ts', '**'];
/** Paths that some of the globs match and others do not. */
const PATHS = ['src/a.ts', 'src/a/b.ts', 'src/a/b.tsx', 'src/x.mjs', 'src/x.mjs.bak', 'src/a.js', 'src/ab.js', 'src/a/b.js', 'docs/a.md',
  'docs/b1.md', 'docs/d.md', 'docs/sub/a.md', 'lib/12.sql', 'lib/1a.sql', 'lib/.sql', 'packages/p/src/i.ts', 'packages/p/q/src/i.ts',
  'test/index.js', 'src/deep/index.mjs', 'index.js', 'a.b', 'axb', 'x/.env', '.env', 'x/env', 'src', 'srcx/a.ts', 'src/'];

test('globToRegExp gives an anchored expression without flags that agrees with matchGlob, also through its source text', () => {
  for (const glob of GLOBS) {
    const re = api.globToRegExp(glob);
    assert.ok(re instanceof RegExp);
    assert.equal(re.flags, '');
    assert.ok(re.source.startsWith('^') && re.source.endsWith('$'), re.source);
    const fromText = new RegExp(re.source);
    for (const path of PATHS) {
      const want = matchGlob(path, glob);
      assert.equal(re.test(path), want, `${glob} on ${path}`);
      assert.equal(fromText.test(path), want, `${glob} on ${path} (source text)`);
    }
  }
  assert.equal(api.globToRegExp('a.b').test('axb'), false, 'a dot is literal');
  assert.throws(() => api.globToRegExp('../x'), /leaves the repository/);
});
