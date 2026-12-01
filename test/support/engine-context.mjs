import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fixtureFiles, walkFiles } from '../../src/checks/engine-util.mjs';
import { fakeResolveBin, fakeRun } from './engine-fakes.mjs';

/** @type {string[]} */
const temps = [];

/**
 * @param {string} [prefix]
 * @returns {string} a new temporary directory, removed by cleanupEngineTemps
 */
export function engineTemp(prefix = 'square2-checks-') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

export function cleanupEngineTemps() {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/**
 * @param {string} dir
 * @param {Record<string, string>} files
 * @returns {string} dir
 */
export function writeTree(dir, files) {
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

/**
 * A guardrail of kind engine.
 * @param {string} id
 * @param {string} engine
 * @param {Record<string, unknown>} [options]
 * @param {Record<string, unknown>} [extra] other fields (scope, exclude, require_reason, …)
 * @returns {import('../../src/model/guardrails.mjs').Guardrail}
 */
export function guardrail(id, engine, options = {}, extra = {}) {
  return /** @type {any} */ ({
    id,
    kind: 'engine',
    state: 'enforce',
    layer: 'gate',
    class: 'invariant',
    level: 2,
    owner: 'team-core',
    law: 'The code keeps this law.',
    proof: { kind: 'decision', anchor: `docs/decisions.md#${id.toLowerCase()}` },
    check: { engine, options },
    scope: ['**'],
    instead: 'fix it',
    ...extra,
  });
}

/**
 * @param {string} root
 * @param {Record<string, any>} [policy]
 * @param {import('../../src/model/guardrails.mjs').Guardrail[]} [guardrails]
 * @returns {import('../../src/model/load.mjs').Model}
 */
export function engineModel(root, policy = {}, guardrails = []) {
  return {
    root,
    policy: { generated: [], engines: {}, vendored_path: null, ...policy },
    guardrails,
    architecture: null,
    review: null,
    evidence: { baseline: /** @type {any} */ ({ schema_version: 2, entries: [] }), exceptions: [], approvals: [] },
    lock: null,
    digest: '0'.repeat(64),
    diagnostics: [],
  };
}

/**
 * A check context. `files` lists the tree (a walk); notices are collected in `notices`.
 * @param {{
 *   root: string,
 *   repoRoot?: string,
 *   mode?: 'tree' | 'fixture',
 *   guardrails: import('../../src/model/guardrails.mjs').Guardrail[],
 *   policy?: Record<string, any>,
 *   run?: import('../../src/base/process.mjs').Run,
 *   resolveBin?: ((name: string, pkg: string) => string[]) | null,
 * }} input
 * @returns {import('../../src/checks/index.mjs').CheckContext & { notices: string[] }}
 */
export function engineContext(input) {
  /** @type {string[]} */
  const notices = [];
  const mode = input.mode ?? 'tree';
  const model = engineModel(input.repoRoot ?? input.root, input.policy, input.guardrails);
  /** @type {import('../../src/checks/index.mjs').CheckContext & { notices: string[] }} */
  const ctx = {
    root: input.root,
    mode,
    model,
    guardrails: input.guardrails,
    files: mode === 'fixture' ? () => fixtureFiles(input.root) : async () => walkFiles(input.root),
    base: null,
    run: input.run ?? fakeRun,
    notice: (line) => { notices.push(line); },
    notices,
  };
  if (input.resolveBin !== null) ctx.resolveBin = input.resolveBin ?? fakeResolveBin;
  return ctx;
}
