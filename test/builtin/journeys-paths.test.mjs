import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { discoverJourneys, generateJourneys, relativePathProblem } from '../../src/checks/builtin/journeys.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const BODY = '## Sub-features\n\nx\n\n## How to get to it\n\nx\n\n## Driving it\n\nopen the page\n\n## Gotchas\n\nnone\n';

/** @returns {any} */
function architecture(dir = 'journeys') {
  return {
    units: [{ id: 'unit-app', path: 'apps/app' }],
    zones: [],
    stores: [],
    journeys: { dir, pattern: '*.md', status: 'active', test_files: ['**/*.test.mjs'], hermetic_tests: { 'test:app': ['apps/**'] } },
  };
}

/** @param {Record<string, string>} [extra] */
function tree(extra = {}) {
  const root = tempDir('square2-journeys-');
  const files = {
    'package.json': JSON.stringify({ scripts: { 'test:app': 'node --test' }, journeyPolicy: { hermetic: ['test:app'] } }),
    'apps/app/main.mjs': '',
    'apps/app/main.test.mjs': '',
    'journeys/sign-in.md': `---\ncovers: ["apps/app/**"]\nunits: ["unit-app"]\nstatus: active\nhermetic: test:app\nlive: none\n---\n${BODY}`,
    ...extra,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, files: Object.keys(files).sort() };
}

/**
 * @param {() => unknown} work
 * @param {string} code
 * @returns {ToolError}
 */
function toolError(work, code) {
  try {
    work();
  } catch (err) {
    assert.ok(err instanceof ToolError, String(err));
    assert.equal(err.code, code, err.message);
    return err;
  }
  assert.fail('nothing was thrown');
}

test('a catalogue path that is not a normalised relative path is [S2-USAGE], and nothing is created', () => {
  const { root, files } = tree();
  const parent = tempDir('square2-journeys-parent-');
  const out = join(parent, 'out');
  mkdirSync(out);
  const model = /** @type {any} */ ({ architecture: architecture() });
  for (const catalog of ['../escaped.json', '/tmp/abs.json', 'cat\\alog.json', '', './x.json', 'a//b.json', 'a/./b.json', 'C:x.json', 'a/..']) {
    toolError(() => generateJourneys({ root, model, files }, catalog, out), 'S2-USAGE');
  }
  assert.deepEqual(readdirSync(out), []);
  assert.deepEqual(readdirSync(parent), ['out']);
  assert.equal(existsSync('/tmp/abs.json'), false);
  generateJourneys({ root, model, files }, 'catalog/journeys.json', out);
  assert.deepEqual(readdirSync(out).sort(), ['catalog', 'journeys']);
});

test('a journey directory that is not a normalised relative path is [S2-MODEL], and nothing is created', () => {
  const { root, files } = tree();
  const out = tempDir('square2-journeys-out-');
  for (const dir of ['../journeys', '/journeys', 'jour\\neys', 'journeys/']) {
    toolError(() => generateJourneys({ root, model: /** @type {any} */ ({ architecture: architecture(dir) }), files }, 'catalog.json', out), 'S2-MODEL');
  }
  assert.deepEqual(readdirSync(out), []);
});

test('relativePathProblem', () => {
  assert.equal(relativePathProblem('a/b.json'), null);
  for (const bad of ['', '/a', 'C:/a', 'a\\b', 'a/../b', './a', 'a/', '..']) assert.notEqual(relativePathProblem(bad), null, bad);
});

test('a journey file that exists and cannot be read is [S2-TOOL]', (t) => {
  const { root, files } = tree();
  mkdirSync(join(root, 'journeys/folder.md'));
  toolError(() => discoverJourneys(root, architecture(), [...files, 'journeys/folder.md'].sort()), 'S2-TOOL');
  if (process.getuid?.() === 0) {
    t.skip('root reads every file');
    return;
  }
  const locked = tree();
  chmodSync(join(locked.root, 'journeys/sign-in.md'), 0o000);
  try {
    toolError(() => discoverJourneys(locked.root, architecture(), locked.files), 'S2-TOOL');
  } finally {
    chmodSync(join(locked.root, 'journeys/sign-in.md'), 0o644);
  }
});

test('a listed journey file that does not exist stays [S2-MODEL]', () => {
  const { root, files } = tree();
  toolError(() => discoverJourneys(root, architecture(), [...files, 'journeys/gone.md'].sort()), 'S2-MODEL');
});
