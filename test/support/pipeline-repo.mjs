import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serializeReport } from '../../src/kernel/report.mjs';
import { runCheck } from '../../src/kernel/run.mjs';
import { ANCHORS, ENGINE_ID, LAYOUT, TODAY, createRepo, decision, engineGuardrail, withArchitecture } from './model-fixture.mjs';
import { ITEMS, REGISTRY, baseRegistryFiles, registry } from './registry-fixture.mjs';
import { builtin } from './repo-fixture.mjs';

export { ENGINE_ID, REGISTRY, TODAY };
export { cleanup } from './model-fixture.mjs';

/**
 * A generator that writes its outputs like ITEMS and then writes `text` into the tracked file
 * `path` of the checkout (its working directory).
 * @param {string} path
 * @param {string} text
 * @returns {string}
 */
export function writingGenerator(path, text) {
  return `${ITEMS}writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(text)});\n`;
}

/**
 * A generator that writes the names of its environment into the file named by its last argument.
 */
export const ENV_GENERATOR = `${ITEMS}writeFileSync(process.argv[process.argv.length - 1], JSON.stringify(Object.keys(process.env)));\n`;

/**
 * @param {string} id
 * @param {Record<string, any>} [fields]
 * @returns {Record<string, any>} a registry of the items generator with the outputs out/*.txt
 */
export function itemsRegistry(id = 'reg-items', fields = {}) {
  return registry(id, { sources: ['gen/source.txt', 'gen/items.mjs'], generator: { argv: ['node', 'gen/items.mjs', '--out-root', '{out}'] }, outputs: ['out/*.txt'], ...fields });
}

/**
 * @typedef {object} PipelineRepoSpec
 * @property {Array<Record<string, any>>} [guardrails] default: the pattern guardrail of model-fixture and ARCH-REGISTRY
 * @property {Array<Record<string, any>>} [registries] default: one items registry
 * @property {Array<Record<string, any>>} [reserved]
 * @property {Record<string, string>} [files] more files, or files that replace the default ones
 * @property {(m: import('./model-fixture.mjs').ModelSpec) => void} [edit] a last change of the model
 */

/**
 * A committed repository with a model that the pipeline runs without workspace tools: by default
 * the pattern guardrail of model-fixture (with its fixtures) and ARCH-REGISTRY with one registry
 * whose tracked outputs equal a fresh generation.
 * @param {PipelineRepoSpec} [spec]
 */
export function pipelineRepo(spec = {}) {
  return createRepo((m) => {
    withArchitecture(m);
    const arch = /** @type {Record<string, any>} */ (m.architecture);
    m.guardrails = spec.guardrails ?? [engineGuardrail(), builtin(REGISTRY)];
    arch.registries = spec.registries ?? [itemsRegistry()];
    arch.reserved = spec.reserved ?? [];
    const edge = arch.edges.forbid[0];
    const state = m.guardrails.find((g) => g.id === edge.id)?.state;
    arch.edges.forbid = state === 'enforce' ? [edge] : [];
    if (state === 'observe') arch.edges.observe = [edge];
    const { 'gen/summary.mjs': _summary, 'summary/count.txt': _count, ...items } = baseRegistryFiles();
    Object.assign(m.files, items, spec.files ?? {});
    if (spec.edit) spec.edit(m);
  });
}

/**
 * @param {string} id
 * @param {string} anchor
 * @returns {Record<string, any>} a built-in guardrail in enforce with a decision proof to an anchor of model-fixture
 */
export function builtinRecord(id, anchor = 'units') {
  return { ...builtin(id), proof: decision(id, anchor) };
}

/**
 * @param {Record<string, any>} [fields]
 * @returns {Record<string, any>} a reserved entry for migrations/<3 digits>-<name>.sql
 */
export function reservedEntry(fields = {}) {
  return { id: 'migration', dir: 'migrations', pattern: '^([0-9]{3})-[a-z]+[.]sql$', unique_prefix: 1, strict: true, append_only: true, feeds: 'the migration runner', why: 'migrations', decided_by: LAYOUT, ...fields };
}

/**
 * Run the pipeline on a repository with the date of the fixtures.
 * @param {string} root
 * @param {Partial<import('../../src/kernel/run.mjs').CheckOptions>} [opts]
 */
export async function pipeline(root, opts = {}) {
  const result = await runCheck({ root, today: TODAY, concurrency: 4, ...opts });
  return { ...result, text: serializeReport(result.report) };
}

/**
 * Add a line to the anchors file of model-fixture, unstaged.
 * @param {string} root
 * @param {string} line
 */
export function appendAnchor(root, line) {
  const path = join(root, ANCHORS);
  writeFileSync(path, `${readFileSync(path, 'utf8')}${line}\n`);
}
