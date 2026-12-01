import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { MODEL_FILES, formatModelFile } from '../../src/model/load.mjs';

export const TODAY = '2026-11-30';
export const ANCHORS = 'docs/decisions.md';
export const ENGINE_ID = 'S2-NO-VENDOR';
export const BUILTIN_ID = 'ARCH-UNIT';
export const EXTERNAL_ID = 'S2-TESTS-RUN';

/** @typedef {keyof typeof MODEL_FILES} ModelFileKey */

/**
 * @typedef {object} ModelSpec
 * @property {Record<string, any>} policy
 * @property {Array<Record<string, any>>} guardrails
 * @property {Array<Record<string, any>> | null} generated
 * @property {Record<string, any> | null} architecture
 * @property {Record<string, any> | null} review
 * @property {Record<string, any> | null} baseline
 * @property {Record<string, any> | null} exceptions
 * @property {Record<string, any> | null} approvals
 * @property {Record<string, any> | null} lock
 * @property {Record<string, string>} files every other file of the repository
 */

/**
 * @param {string} id
 * @param {string} anchor
 * @returns {{ kind: 'decision', anchor: string }}
 */
export function decision(id, anchor = id) {
  return { kind: 'decision', anchor: `${ANCHORS}#${anchor}` };
}

/** @returns {Record<string, any>} */
export function engineGuardrail() {
  return {
    id: ENGINE_ID,
    kind: 'engine',
    state: 'enforce',
    layer: 'gate',
    class: 'invariant',
    level: 2,
    owner: 'team-core',
    law: 'Application code does not import the vendor package.',
    proof: decision(ENGINE_ID, 'no-vendor'),
    check: { engine: 'pattern', options: { pattern: 'from .vendor.' } },
    scope: ['src/**'],
    instead: 'import the port in src/ports instead',
  };
}

/** @returns {Record<string, any>} */
export function builtinGuardrail() {
  return {
    id: BUILTIN_ID,
    kind: 'builtin',
    state: 'enforce',
    layer: 'gate',
    class: 'invariant',
    level: 1,
    owner: 'team-core',
    law: 'Every package belongs to exactly one declared unit.',
    proof: decision(BUILTIN_ID, 'units'),
    instead: 'declare the unit in .square2/architecture.json',
  };
}

/** @returns {Record<string, any>} */
export function externalGuardrail() {
  return {
    id: EXTERNAL_ID,
    kind: 'external',
    state: 'enforce',
    layer: 'tests',
    class: 'invariant',
    level: 3,
    owner: 'team-core',
    law: 'The unit tests pass before a change lands.',
    proof: decision(EXTERNAL_ID, 'tests-run'),
    check: { external: 'test', command: 'npm test' },
  };
}

/** @returns {ModelSpec} */
export function baseModel() {
  return {
    policy: {
      schema_version: 2,
      branch: 'main',
      approvers: ['approver-one'],
      protected: ['.square2/**'],
      max_exception_ttl_days: 90,
      vendored_path: null,
      anchors: [ANCHORS],
    },
    guardrails: [builtinGuardrail(), engineGuardrail(), externalGuardrail()],
    generated: null,
    architecture: null,
    review: null,
    baseline: null,
    exceptions: null,
    approvals: null,
    lock: null,
    files: {
      [ANCHORS]: '# Decisions\n\n<a id="no-vendor"></a>\n## No vendor imports\n\n<a id="units"></a>\n## Units\n\n<a id="tests-run"></a>\n## Tests run\n',
      'src/app.ts': 'export const app = 1;\n',
      [`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`]: "import x from 'vendor';\n",
      [`.square2/fixtures/${ENGINE_ID}/good/src/a.ts`]: "import x from './ports/x';\n",
    },
  };
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string} standard output
 */
export function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** @type {string[]} */
const temps = [];

/** Remove every repository this module made. */
export function cleanup() {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/**
 * @param {string} prefix
 * @returns {string}
 */
export function tempDir(prefix = 'square2-model-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

/**
 * @param {ModelSpec} m
 * @returns {Record<string, string>} every file of the repository with its text
 */
export function modelTexts(m) {
  /** @type {Record<string, string>} */
  const out = { ...m.files };
  /** @type {Array<[ModelFileKey, unknown]>} */
  const docs = [
    ['policy', m.policy],
    ['guardrails', { schema_version: 2, guardrails: m.guardrails }],
    ['generated', m.generated === null ? null : { schema_version: 2, guardrails: m.generated }],
    ['architecture', m.architecture],
    ['review', m.review],
    ['baseline', m.baseline],
    ['exceptions', m.exceptions],
    ['approvals', m.approvals],
    ['lock', m.lock],
  ];
  for (const [key, value] of docs) if (value !== null && value !== undefined) out[MODEL_FILES[key]] = formatModelFile(value);
  return out;
}

/**
 * A repository handle.
 * @typedef {object} Repo
 * @property {string} root
 * @property {(path: string, text: string) => void} put write a file and stage it
 * @property {(key: ModelFileKey, value: unknown) => void} write write a model file in canonical form and stage it
 * @property {(path: string) => void} remove delete a file and stage the removal
 * @property {(message?: string) => string} commit commit everything staged and return the commit id
 * @property {(args: string[]) => string} git
 */

/**
 * A temporary git repository with a valid minimal model: a policy, one engine guardrail with
 * fixtures and a decision proof, one built-in and one external guardrail. `edit` changes the
 * model before anything is written.
 * @param {(m: ModelSpec) => void} [edit]
 * @param {{ commit?: boolean }} [opts] commit: make one commit of the whole tree (default true)
 * @returns {Repo & { model: ModelSpec }}
 */
export function createRepo(edit, opts = {}) {
  const m = baseModel();
  if (edit) edit(m);
  const root = join(tempDir(), 'repo');
  mkdirSync(root);
  git(root, ['init', '-q']);
  /** @param {string} path @param {string} text */
  const writeFile = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries(modelTexts(m))) writeFile(path, text);
  git(root, ['add', '-A']);
  /** @type {Repo} */
  const repo = {
    root,
    put: (path, text) => {
      writeFile(path, text);
      git(root, ['add', '-A', '--', path]);
    },
    write: (key, value) => repo.put(MODEL_FILES[key], formatModelFile(value)),
    remove: (path) => git(root, ['rm', '-q', '-r', '--', path]),
    commit: (message = 'change') => {
      git(root, ['commit', '-q', '--allow-empty', '-m', message]);
      return git(root, ['rev-parse', 'HEAD']);
    },
    git: (args) => git(root, args),
  };
  if (opts.commit !== false) repo.commit('model');
  return { ...repo, model: m };
}

/**
 * @param {string[]} diagnostics
 * @param {string} needle
 * @returns {string[]} the lines that contain the needle
 */
export function linesWith(diagnostics, needle) {
  return diagnostics.filter((d) => d.includes(needle));
}

export const LAYOUT = `${ANCHORS}#layout`;

/**
 * A valid architecture for the base model, with one registry, and the files it needs.
 * @returns {{ architecture: Record<string, any>, files: Record<string, string> }}
 */
export function baseArchitecture() {
  const why = (/** @type {string} */ w) => ({ why: w, decided_by: LAYOUT });
  return {
    architecture: {
      schema_version: 2,
      workspaces: [{ id: 'pnpm', kind: 'pnpm', dir: '.', root: 'aggregator', ...why('pnpm members') }],
      layers: [{ id: 'lib', may_import: [], ...why('libraries') }],
      units: [{ id: 'unit-app', path: 'src', kind: 'package', layer: 'lib', language: 'ts', runtime: 'shared', member_of: ['pnpm'], ...why('the application') }],
      zones: [{ id: 'zone-app-entry', unit: 'unit-app', role: 'entry', paths: ['src/app.ts'], ...why('its entry') }],
      edges: { source: ANCHORS, forbid: [{ id: ENGINE_ID, ...why('no vendor imports') }], ...why('edges') },
      stores: [],
      registries: [{ id: 'reg-items', sources: ['gen/items.mjs'], generator: { argv: ['node', 'gen/items.mjs', '{out}'] }, outputs: ['out/*.txt'], ...why('items') }],
      reserved: [],
      journeys: { dir: 'journeys', pattern: '*.md', status: 'planned', ...why('journeys') },
      owners: [],
      generated_marker: {
        lines: 5,
        patterns: [{ kind: 'hash-comment', files: ['**/*.txt'], regex: '^\\s*#\\s*generated' }],
        names: [],
        prospective: [],
        exclude: [],
        block_begin: 'square2:begin',
        block_end: 'square2:end',
        ...why('headers'),
      },
    },
    files: {
      'gen/items.mjs': 'export {};\n',
      'out/item-0.txt': '# generated by gen/items.mjs\nALPHA\n',
    },
  };
}

/**
 * Add the base architecture to a model spec, with its files and its anchor.
 * @param {ModelSpec} m
 */
export function withArchitecture(m) {
  const { architecture, files } = baseArchitecture();
  m.architecture = architecture;
  Object.assign(m.files, files);
  m.files[ANCHORS] += '\n<a id="layout"></a>\n## Layout\n';
}
