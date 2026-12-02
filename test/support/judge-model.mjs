import { MODEL_FILES, readModelTexts } from '../../src/model/load.mjs';
import { ANCHORS, ENGINE_ID, TODAY, baseArchitecture, baseModel, modelTexts } from './model-fixture.mjs';

/** @typedef {import('./model-fixture.mjs').ModelSpec} ModelSpec */
/** @typedef {import('../../src/judge/ratchet.mjs').RatchetModel} RatchetModel */

export const SCHEMA_URI = 'https://example.invalid/square2/model.v2.json';
export const SECOND_ENGINE_ID = 'S2-NO-EVAL';
export const COMMAND_ID = 'S2-RUN-SCRIPT';

/**
 * A valid model that holds every field of schemas/model.v2.json that carries an `x-policy` mark,
 * each with a value, so that every mark has a place to be edited.
 * @returns {ModelSpec}
 */
export function fullModel() {
  const m = baseModel();
  const layout = `${ANCHORS}#layout`;
  m.files[ANCHORS] += '\n<a id="layout"></a>\n## Layout\n';
  m.policy = {
    $schema: SCHEMA_URI,
    schema_version: 2,
    branch: 'main',
    approvers: ['approver-one', 'approver-two'],
    protected: ['scripts/**', 'tools/kit/**'],
    watched: ['package.json#/scripts/test'],
    max_exception_ttl_days: 90,
    generated: ['out/**'],
    engines: { eslint: { config: 'eslint.config.mjs', command: ['node', 'node_modules/eslint/bin/eslint.js'] } },
    env: ['VITEST_MAX_WORKERS'],
    vendored_path: null,
    anchors: [ANCHORS],
    commands: { check: 'square2 check', generate: 'square2 generate' },
    enforcement_file: null,
  };
  const engine = /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID));
  Object.assign(engine, {
    exclude: ['src/legacy/**'],
    retire_when: 'the vendor package is gone',
    retire_only_when: 'no file imports it',
    compensates_for: 'a missing port',
    measure: 'imports of the vendor package',
    note: 'kept small',
  });
  m.guardrails.push({
    id: SECOND_ENGINE_ID,
    kind: 'engine',
    state: 'observe',
    layer: 'gate',
    class: 'crutch',
    level: 3,
    owner: 'team-core',
    law: 'No code calls eval.',
    proof: { kind: 'decision', anchor: `${ANCHORS}#no-vendor` },
    check: { engine: 'pattern', options: { pattern: 'eval\\(' } },
    scope: ['src/**', 'lib/**'],
    instead: 'parse the data instead',
  });
  m.guardrails.push({
    id: COMMAND_ID,
    kind: 'engine',
    state: 'proposed',
    layer: 'gate',
    class: 'invariant',
    level: 2,
    owner: 'team-core',
    law: 'The script finds nothing.',
    proof: null,
    check: { engine: 'command', options: { argv: ['node', 'scripts/check.mjs', '{root}'] } },
    scope: ['src/**'],
    instead: 'fix what the script prints',
  });
  const { architecture, files } = baseArchitecture();
  Object.assign(m.files, files);
  const why = (/** @type {string} */ w) => ({ why: w, decided_by: layout });
  m.architecture = {
    ...architecture,
    $schema: SCHEMA_URI,
    workspaces: [{ id: 'pnpm', kind: 'pnpm', dir: '.', root: 'aggregator', ...why('pnpm members'), failure_commit: '1234567' }],
    layers: [{ id: 'app', may_import: ['lib'], ...why('applications') }, { id: 'lib', may_import: [], ...why('libraries') }],
    units: [
      { id: 'unit-app', path: 'src', kind: 'package', layer: 'app', language: 'ts', runtime: 'node', member_of: ['pnpm'], entrypoints: { '.': 'zone-app-entry' }, tests: ['test/app/**'], ...why('the application') },
      { id: 'unit-lib', path: 'lib', kind: 'package', layer: 'lib', language: 'ts', runtime: 'shared', member_of: ['pnpm'], ...why('the library') },
    ],
    zones: [
      { id: 'zone-app-entry', unit: 'unit-app', role: 'entry', paths: ['src/app.ts'], ...why('its entry') },
      { id: 'zone-app-store', unit: 'unit-app', role: 'adapter', paths: ['src/store/**'], ...why('the store adapter') },
    ],
    edges: {
      source: ANCHORS,
      forbid: [{ id: ENGINE_ID, ...why('no vendor imports'), extension: { allow: ['ports'] } }],
      observe: [{ id: 'lib-to-app', ...why('a library does not import an application') }],
      ...why('edges'),
      owner: 'team-core',
    },
    stores: [{ id: 'cache', kind: 'sqlite-file', owner: { unit: 'unit-app', file: 'src/store/cache.ts' }, schema: ['src/store/*.sql'], writers: ['zone-app-store'], ...why('the cache') }],
    registries: [
      { id: 'reg-items', sources: ['gen/items.mjs'], prepare: ['node', 'gen/prepare.mjs'], generator: { argv: ['node', 'gen/items.mjs', '{out}'], timeout_s: 60 }, outputs: ['out/*.txt'], ...why('items') },
      { id: 'reg-index', sources: ['gen/index.mjs'], generator: { argv: ['node', 'gen/index.mjs', '{out}'] }, outputs: ['out/index/*.json'], after: ['reg-items'], inputs: 'out', ...why('the index of items') },
    ],
    reserved: [{ id: 'migrations', dir: 'db/migrations', pattern: '^\\d{4}-[a-z-]+\\.sql$', exclude: ['README.md'], feeds: 'the migration runner', prefix_pattern: '^(\\d{4})', unique_prefix: 1, strict: true, append_only: true, ...why('migrations') }],
    journeys: { dir: 'journeys', pattern: '*.md', status: 'active', test_files: ['**/*.spec.ts'], hermetic_tests: { 'test:unit': ['test/**/*.spec.ts'] }, ...why('journeys') },
    owners: [{ id: 'core', who: 'team-core', review_required: ['src/**'], ...why('the core team') }],
    generated_marker: {
      ...architecture.generated_marker,
      lines: 5,
      patterns: [
        { kind: 'hash-comment', files: ['**/*.txt'], regex: '^\\s*#\\s*generated' },
        { kind: 'slash-comment', files: ['out/**/*.json', 'gen/**/*.ts'], regex: '^\\s*//\\s*generated' },
      ],
      names: ['**/*.lock'],
      prospective: ['gen/**/*.ts'],
      exclude: ['docs/**'],
    },
  };
  m.review = {
    $schema: SCHEMA_URI,
    schema_version: 2,
    language: 'en',
    notify: ['reviewer-one'],
    max_new_issues_per_run: 3,
    reviewers: [{ family: 'family-a', provider: 'provider-a', model: 'model-a' }],
    risk_paths: ['src/**'],
    exclude: ['docs/**'],
    max_findings: 10,
    max_input_tokens: 100000,
    max_calls_per_run: 4,
    skip_note: false,
    triage_patterns: ['TODO'],
    price: { input: 1, cached: 0.1, output: 4, currency: 'USD' },
    budget: { monthly_minutes: 100, workflows: ['review'], jobs: { review: 10 } },
    trailers: { author: ['Co-Authored-By'], change_id: ['Change-Id'], provenance: ['Generated-By'] },
  };
  Object.assign(m.files, {
    'package.json': '{ "scripts": { "test": "node --test" } }\n',
    'scripts/check.mjs': 'export {};\n',
    'tools/kit/run.mjs': 'export {};\n',
    'lib/index.ts': 'export const lib = 1;\n',
    'src/store/cache.ts': 'export const cache = 1;\n',
    'src/store/schema.sql': 'create table t (id int);\n',
    'test/app/a.spec.ts': 'export {};\n',
    'db/migrations/0001-init.sql': 'select 1;\n',
    'db/migrations/README.md': '# Migrations\n',
    'journeys/one.md': '# One\n',
    'eslint.config.mjs': 'export default [];\n',
  });
  return m;
}

/**
 * @param {ModelSpec} m
 * @returns {RatchetModel} the data that the ratchet compares, read from a model spec without checks
 */
export function ratchetModel(m) {
  return {
    policy: m.policy,
    guardrails: [...m.guardrails, ...(m.generated ?? [])],
    architecture: m.architecture,
    review: m.review,
    evidence: {
      baseline: { entries: m.baseline?.entries ?? [] },
      exceptions: m.exceptions?.exceptions ?? [],
    },
  };
}

/**
 * The diagnostics of a model spec as the judge reads it from a tree: the checks of readModelTexts.
 * @param {ModelSpec} m
 * @returns {string[]}
 */
export function specDiagnostics(m) {
  const texts = modelTexts(m);
  /** @type {Record<string, string>} */
  const byKey = {};
  for (const [key, path] of Object.entries(MODEL_FILES)) if (texts[path] !== undefined) byKey[key] = texts[path];
  return readModelTexts(byKey, { today: TODAY }).diagnostics;
}
