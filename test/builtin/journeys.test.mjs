import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { discoverJourneys, drivingLines, generateJourneys } from '../../src/checks/builtin/journeys.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const BODY = '## Sub-features\n\nx\n\n## How to get to it\n\nx\n\n## Driving it\n\nopen the page\n```\n## Gotchas\n```\nclick save\n\n## Gotchas\n\nnone\n';

/**
 * @param {string} front
 * @returns {string} a journey file
 */
function journey(front) {
  return `---\n${front}\n---\n${BODY}`;
}

/** @returns {any} the parts of an architecture that the journeys read */
function architecture() {
  return {
    units: [
      { id: 'unit-app', path: 'apps/app' },
      { id: 'unit-lib', path: 'libs/lib', tests: ['tests/lib/**'] },
    ],
    zones: [{ id: 'zone-app-entry' }],
    stores: [],
    journeys: {
      dir: 'journeys',
      pattern: '*.md',
      status: 'active',
      test_files: ['**/*.test.mjs'],
      hermetic_tests: { 'test:app': ['apps/**', 'tests/**'] },
    },
  };
}

/**
 * @param {Record<string, string>} files
 * @returns {{ root: string, files: string[] }}
 */
function tree(files) {
  const root = tempDir('square2-journeys-');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return { root, files: Object.keys(files).sort() };
}

/** @returns {Record<string, string>} */
function baseFiles() {
  return {
    'package.json': JSON.stringify({ scripts: { 'test:app': 'node --test' }, journeyPolicy: { hermetic: ['test:app'] } }),
    'apps/app/main.mjs': '',
    'apps/app/main.test.mjs': '',
    'tests/lib/lib.test.mjs': '',
    'journeys/README.md': '# old\n',
    'journeys/sign-in.md': journey('covers: ["apps/app/**"]\nunits: ["unit-app"]\nconsumes: ["unit-lib"]\nzones: ["zone-app-entry"]\nstatus: active\nhermetic: test:app\nlive: "pnpm run live"'),
  };
}

/**
 * @param {() => unknown} work
 * @param {RegExp} message
 */
function throwsModel(work, message) {
  assert.throws(work, (err) => err instanceof ToolError && err.code === 'S2-MODEL' && message.test(err.message));
}

test('drivingLines: the lines of "Driving it" outside fences; every heading is needed', () => {
  assert.deepEqual(drivingLines(BODY), ['', 'open the page', '```', '## Gotchas', '```', 'click save', '']);
  assert.deepEqual(drivingLines(BODY.replaceAll('\n', '\r\n')), drivingLines(BODY));
  throwsModel(() => drivingLines('## Sub-features\n## Driving it\n## Gotchas\n'), /missing heading "## How to get to it"/);
});

test('discoverJourneys reads the front matter, sorted and without the README', () => {
  const { root, files } = tree(baseFiles());
  assert.deepEqual(discoverJourneys(root, architecture(), files), [{
    id: 'sign-in',
    file: 'journeys/sign-in.md',
    status: 'active',
    covers: ['apps/app/**'],
    units: ['unit-app'],
    consumes: ['unit-lib'],
    zones: ['zone-app-entry'],
    stores: [],
    hermetic: 'test:app',
    live: 'pnpm run live',
  }]);
});

test('discoverJourneys refuses wrong journeys with [S2-MODEL] naming the file', () => {
  /** @type {Array<[string, RegExp]>} */
  const cases = [
    ['covers: ["nothing/**"]\nstatus: active\nhermetic: test:app\nlive: none', /journeys\/sign-in\.md: covers glob "nothing\/\*\*" matches no file/],
    ['covers: ["apps/**"]\nunits: ["unit-x"]\nstatus: active\nhermetic: test:app\nlive: none', /unknown units id "unit-x"/],
    ['covers: ["apps/**"]\nstatus: done\nhermetic: test:app\nlive: none', /status must be active or planned/],
    ['covers: ["apps/**"]\nstatus: active\nhermetic: test:other\nlive: none', /hermetic "test:other" must name a root package script/],
    ['covers: ["apps/**"]\nstatus: active\nhermetic: test:app\nlive: {"status": "needs-owner-input", "question": "who"}', /live must be a quoted command/],
    ['covers: ["apps/**"]\ncovers: ["apps/**"]', /duplicate covers/],
    ['owner: me', /unrecognized field: owner: me/],
  ];
  for (const [front, message] of cases) {
    const { root, files } = tree({ ...baseFiles(), 'journeys/sign-in.md': journey(front) });
    throwsModel(() => discoverJourneys(root, architecture(), files), message);
  }
  const missing = tree({ ...baseFiles(), 'journeys/sign-in.md': '# no front matter\n' });
  throwsModel(() => discoverJourneys(missing.root, architecture(), missing.files), /missing front matter/);
});

test('discoverJourneys keeps the tests of a unit inside the hermetic script of its journeys', () => {
  const files = { ...baseFiles(), 'apps/app/extra.test.mjs': '' };
  const arch = architecture();
  arch.journeys.hermetic_tests = { 'test:app': ['tests/**'] };
  const t = tree(files);
  throwsModel(() => discoverJourneys(t.root, arch, t.files), /unit "unit-app" has tests outside script "test:app": apps\/app\/extra\.test\.mjs, apps\/app\/main\.test\.mjs/);
  const noRoots = architecture();
  noRoots.journeys.hermetic_tests = {};
  throwsModel(() => discoverJourneys(t.root, noRoots, t.files), /script "test:app" has no declared hermetic_tests/);
  const empty = tree({ 'package.json': '{}' });
  throwsModel(() => discoverJourneys(empty.root, architecture(), empty.files), /journeys: no journey files/);
});

test('generateJourneys writes the index and the catalogue into the output directory only', () => {
  const { root, files } = tree(baseFiles());
  const out = tempDir('square2-journeys-out-');
  const model = /** @type {any} */ ({ architecture: architecture() });
  const journeys = generateJourneys({ root, model, files }, 'catalog/journeys.json', out);
  assert.deepEqual(journeys.map((j) => j.id), ['sign-in']);
  assert.equal(readFileSync(join(out, 'journeys/README.md'), 'utf8'), [
    '<!-- Generated from journey front matter. -->',
    '# Verification journeys',
    '',
    '| Journey | Status | Hermetic script |',
    '| --- | --- | --- |',
    '| [sign-in](sign-in.md) | active | `pnpm run test:app` |',
    '',
  ].join('\n'));
  assert.deepEqual(JSON.parse(readFileSync(join(out, 'catalog/journeys.json'), 'utf8')), journeys);
  assert.equal(readFileSync(join(root, 'journeys/README.md'), 'utf8'), '# old\n', 'the tree is not written');
  throwsModel(() => generateJourneys({ root, model: /** @type {any} */ ({ architecture: null }), files }, 'catalog/journeys.json', out), /architecture\.json is missing/);
});
