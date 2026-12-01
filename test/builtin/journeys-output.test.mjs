import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { discoverJourneys, generateJourneys, relativePathProblem } from '../../src/checks/builtin/journeys.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const BODY = '## Sub-features\n\nx\n\n## How to get to it\n\nx\n\n## Driving it\n\nopen the page\n\n## Gotchas\n\nnone\n';

/**
 * @param {{ dir?: string, status?: string }} [opts]
 * @returns {any}
 */
function architecture({ dir = 'journeys', status = 'active' } = {}) {
  return {
    units: [{ id: 'unit-app', path: 'apps/app' }],
    zones: [],
    stores: [],
    journeys: { dir, pattern: '*.md', status, test_files: ['**/*.test.mjs'], hermetic_tests: { 'test:app': ['apps/**'] } },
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
    assert.ok(err instanceof ToolError, String(err instanceof Error ? err.stack : err));
    assert.equal(err.code, code, err.message);
    return err;
  }
  assert.fail('nothing was thrown');
}

test('a catalogue path that is the index, lies below it or is a directory above it is [S2-USAGE], and nothing is created', () => {
  const { root, files } = tree();
  const out = tempDir('square2-journeys-out-');
  const model = /** @type {any} */ ({ architecture: architecture() });
  for (const catalog of ['journeys/README.md', 'Journeys/readme.MD', 'journeys/README.md/catalog.json', 'journeys', 'JOURNEYS']) {
    const err = toolError(() => generateJourneys({ root, model, files }, catalog, out), 'S2-USAGE');
    assert.match(err.message, /collides with the journey index journeys\/README\.md/);
  }
  assert.deepEqual(readdirSync(out), []);
  const nested = /** @type {any} */ ({ architecture: architecture({ dir: 'docs/journeys' }) });
  const deep = tree({ 'docs/journeys/sign-in.md': `---\ncovers: ["apps/app/**"]\nunits: ["unit-app"]\nstatus: active\nhermetic: test:app\nlive: none\n---\n${BODY}` });
  toolError(() => generateJourneys({ root: deep.root, model: nested, files: deep.files }, 'docs', out), 'S2-USAGE');
  assert.deepEqual(readdirSync(out), []);
  generateJourneys({ root, model, files }, 'journeys/catalog.json', out);
  assert.deepEqual(readdirSync(join(out, 'journeys')).sort(), ['README.md', 'catalog.json']);
});

test('relativePathProblem refuses control characters and white space at the start or the end', () => {
  for (const bad of ['a\u0000b', 'a\u001fb', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b', 'a\nb', ' a', 'a ', 'a\t', '\u00a0a']) {
    assert.notEqual(relativePathProblem(bad), null, JSON.stringify(bad));
  }
  assert.equal(relativePathProblem('a b/c d.json'), null);
  const { root, files } = tree();
  const out = tempDir('square2-journeys-out-');
  toolError(() => generateJourneys({ root, model: /** @type {any} */ ({ architecture: architecture() }), files }, 'cat\u0000.json', out), 'S2-USAGE');
  assert.deepEqual(readdirSync(out), []);
});

test('the journey directory must be a normalised relative path, also without journey files', () => {
  const { root } = tree();
  const parent = tempDir('square2-journeys-parent-');
  const out = join(parent, 'out');
  mkdirSync(out);
  for (const dir of ['../escaped', '/abs', 'a\\b', 'dir/']) {
    const model = /** @type {any} */ ({ architecture: architecture({ dir, status: 'planned' }) });
    const err = toolError(() => generateJourneys({ root, model, files: ['package.json'] }, 'catalog.json', out), 'S2-MODEL');
    assert.match(err.message, /journeys\.dir/);
  }
  assert.deepEqual(readdirSync(out), []);
  assert.deepEqual(readdirSync(parent), ['out']);
});

test('a failing create or write is [S2-TOOL] naming the path below the output directory and the code', () => {
  const { root, files } = tree();
  const model = /** @type {any} */ ({ architecture: architecture() });
  const blockedDir = tempDir('square2-journeys-out-');
  writeFileSync(join(blockedDir, 'journeys'), 'a file\n');
  const err = toolError(() => generateJourneys({ root, model, files }, 'catalog/journeys.json', blockedDir), 'S2-TOOL');
  assert.match(err.message, /^cannot write journeys below the output directory \((EEXIST|ENOTDIR)\)$/);
  const blockedCatalog = tempDir('square2-journeys-out-');
  writeFileSync(join(blockedCatalog, 'catalog'), 'a file\n');
  const second = toolError(() => generateJourneys({ root, model, files }, 'catalog/journeys.json', blockedCatalog), 'S2-TOOL');
  assert.match(second.message, /^cannot write catalog below the output directory \((EEXIST|ENOTDIR)\)$/);
  const busy = tempDir('square2-journeys-out-');
  mkdirSync(join(busy, 'catalog.json'));
  const third = toolError(() => generateJourneys({ root, model, files }, 'catalog.json', busy), 'S2-TOOL');
  assert.match(third.message, /^cannot write catalog\.json below the output directory \(EISDIR\)$/);
});

test('only wrong data is [S2-MODEL]: a package.json that is no JSON object names package.json; an error of the code is not caught', () => {
  for (const text of ['null', '[]', '"text"', '5']) {
    const { root, files } = tree({ 'package.json': text });
    const err = toolError(() => discoverJourneys(root, architecture(), files), 'S2-MODEL');
    assert.equal(err.message, 'package.json is no JSON object');
  }
  const broken = tree({ 'package.json': '{' });
  assert.match(toolError(() => discoverJourneys(broken.root, architecture(), broken.files), 'S2-MODEL').message, /^package\.json cannot be read as JSON/);
  const { root, files } = tree();
  const noUnits = architecture();
  delete noUnits.units;
  assert.throws(() => discoverJourneys(root, noUnits, files), (err) => err instanceof TypeError && !(err instanceof ToolError));
  const badScript = tree({ 'package.json': JSON.stringify({ scripts: { 'test:app': 5 }, journeyPolicy: { hermetic: ['test:app'] } }) });
  assert.match(toolError(() => discoverJourneys(badScript.root, architecture(), badScript.files), 'S2-MODEL').message, /hermetic "test:app" must name a root package script/);
});
