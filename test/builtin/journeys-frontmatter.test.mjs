import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { discoverJourneys, generateJourneys } from '../../src/checks/builtin/journeys.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const BODY = '## Sub-features\n\nx\n\n## How to get to it\n\nx\n\n## Driving it\n\nopen the page\n\n## Gotchas\n\nnone\n';
const GOOD = { covers: '["apps/app/**"]', units: '["unit-app"]', status: 'active', hermetic: 'test:app', live: 'none' };

/**
 * @param {{ dir?: string }} [opts]
 * @returns {any}
 */
function architecture({ dir = 'journeys' } = {}) {
  return {
    units: [{ id: 'unit-app', path: 'apps/app' }],
    zones: [{ id: 'zone-app' }],
    stores: [{ id: 'store-app' }],
    journeys: { dir, pattern: '*.md', status: 'active', test_files: ['**/*.test.mjs'], hermetic_tests: { 'test:app': ['apps/**'] } },
  };
}

/**
 * @param {Record<string, string>} fields
 * @param {{ dir?: string, extra?: Record<string, string> }} [opts]
 */
function tree(fields = GOOD, { dir = 'journeys', extra = {} } = {}) {
  const root = tempDir('square2-journeys-');
  const front = Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join('\n');
  const files = {
    'package.json': JSON.stringify({ scripts: { 'test:app': 'node --test' }, journeyPolicy: { hermetic: ['test:app'] } }),
    'apps/app/main.mjs': '',
    'apps/app/main.test.mjs': '',
    [`${dir}/sign-in.md`]: `---\n${front}\n---\n${BODY}`,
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

test('a covers glob that is no glob of the dialect is [S2-MODEL] naming the file and the field', () => {
  for (const glob of ['../x', '/abs', 'apps\\\\app']) {
    const { root, files } = tree({ ...GOOD, covers: JSON.stringify([glob]) });
    const err = toolError(() => discoverJourneys(root, architecture(), files), 'S2-MODEL');
    assert.match(err.message, /^journeys\/sign-in\.md: covers glob /, err.message);
  }
});

test('hermetic that is no text is [S2-MODEL] naming the file and the field', () => {
  for (const value of ['{"toString": 1}', '{"a": 1}', '5', '["test:app"]']) {
    const { root, files } = tree({ ...GOOD, hermetic: value });
    const err = toolError(() => discoverJourneys(root, architecture(), files), 'S2-MODEL');
    assert.match(err.message, /^journeys\/sign-in\.md: hermetic must be a text, not /, err.message);
  }
});

test('every other field with a wrong type is [S2-MODEL] naming the file and the field', () => {
  /** @type {Array<[string, string, RegExp]>} */
  const cases = [
    ['covers', '"apps/**"', /covers needs an array of strings/],
    ['covers', '[1]', /covers needs an array of strings/],
    ['covers', '{"a": 1}', /covers needs an array of strings/],
    ['units', '"unit-app"', /units needs an array of strings/],
    ['units', '[null]', /units needs an array of strings/],
    ['consumes', '{"toString": 1}', /consumes needs an array of strings/],
    ['zones', '[[]]', /zones needs an array of strings/],
    ['stores', '5', /stores needs an array of strings/],
    ['status', '{"toString": 1}', /status must be active or planned/],
    ['status', '["active"]', /status must be active or planned/],
    ['live', '5', /live must be a quoted command/],
    ['live', '["status", "question"]', /live must be a quoted command/],
    ['live', 'null', /live must be a quoted command/],
    ['live', '{"status": "needs-owner-input", "question": 5}', /live must contain exactly two string fields/],
  ];
  for (const [key, value, message] of cases) {
    const { root, files } = tree({ ...GOOD, [key]: value });
    const err = toolError(() => discoverJourneys(root, architecture(), files), 'S2-MODEL');
    assert.match(err.message, /^journeys\/sign-in\.md: /, `${key}: ${err.message}`);
    assert.match(err.message, message, `${key} ${value}: ${err.message}`);
  }
});

test('messages name repository paths, never the root', () => {
  const missing = tree();
  const gone = toolError(() => discoverJourneys(missing.root, architecture(), [...missing.files, 'journeys/gone.md'].sort()), 'S2-MODEL');
  assert.equal(gone.message, 'journeys/gone.md: journeys/gone.md does not exist');
  const pkgGone = tree();
  rmSync(join(pkgGone.root, 'package.json'));
  const noPkg = toolError(() => discoverJourneys(pkgGone.root, architecture(), pkgGone.files), 'S2-MODEL');
  assert.equal(noPkg.message, 'package.json does not exist');
  const folder = tree();
  mkdirSync(join(folder.root, 'journeys/folder.md'));
  const unreadable = toolError(() => discoverJourneys(folder.root, architecture(), [...folder.files, 'journeys/folder.md'].sort()), 'S2-TOOL');
  assert.equal(unreadable.message, 'cannot read journeys/folder.md (EISDIR)');
  for (const [{ root }, e] of [[missing, gone], [pkgGone, noPkg], [folder, unreadable]]) {
    assert.ok(!e.message.includes(root), e.message);
    assert.ok(!e.instead.includes(root), e.instead);
  }
});

test('the catalogue and the index are compared in NFC and without case', () => {
  const decomposed = 'docs/cafe\u0301';
  const composed = 'docs/caf\u00e9';
  const { root, files } = tree(GOOD, { dir: decomposed });
  const out = tempDir('square2-journeys-out-');
  const model = /** @type {any} */ ({ architecture: architecture({ dir: decomposed }) });
  for (const catalog of [`${composed}/README.md`, `${composed.toUpperCase()}/readme.md`, composed, 'DOCS']) {
    const err = toolError(() => generateJourneys({ root, model, files }, catalog, out), 'S2-USAGE');
    assert.match(err.message, /collides with the journey index/);
  }
  assert.deepEqual(readdirSync(out), []);
});

test('a catalogue directly in the journey directory that ends in .md is [S2-USAGE]', () => {
  const { root, files } = tree();
  const out = tempDir('square2-journeys-out-');
  const model = /** @type {any} */ ({ architecture: architecture() });
  for (const catalog of ['journeys/catalog.md', 'journeys/sign-in.md', 'Journeys/Catalog.MD']) {
    const err = toolError(() => generateJourneys({ root, model, files }, catalog, out), 'S2-USAGE');
    assert.match(err.message, /would be read as a journey/);
  }
  assert.deepEqual(readdirSync(out), []);
  generateJourneys({ root, model, files }, 'journeys/nested/catalog.md', out);
  generateJourneys({ root, model, files }, 'journeys/catalog.json', out);
  assert.deepEqual(readdirSync(join(out, 'journeys')).sort(), ['README.md', 'catalog.json', 'nested']);
});

test('a wrong call is no failure of the file system: it leaves as a TypeError', () => {
  const { root, files } = tree();
  const model = /** @type {any} */ ({ architecture: architecture() });
  assert.throws(() => generateJourneys({ root, model, files }, 'catalog.json', /** @type {any} */ (undefined)), (err) => err instanceof TypeError && !(err instanceof ToolError) && /** @type {any} */ (err).code === 'ERR_INVALID_ARG_TYPE');
});
