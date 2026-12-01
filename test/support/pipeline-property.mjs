import fc from 'fast-check';
import { ANCHORS, LAYOUT, createRepo, decision, engineGuardrail, withArchitecture } from './model-fixture.mjs';
import { REGISTRY } from './registry-fixture.mjs';
import { builtin } from './repo-fixture.mjs';

const TOKENS = ['alpha', 'beta', 'gamma', 'delta'];
const DIRS = ['src', 'lib'];

/**
 * @typedef {object} PatternGuardrail
 * @property {string} id
 * @property {string} token what the pattern matches
 * @property {string} dir the directory of its scope
 * @property {'observe' | 'enforce'} state
 * @property {boolean} generated whether guardrails.generated.json holds it
 */

/**
 * @typedef {object} TreeCase
 * @property {PatternGuardrail[]} guardrails
 * @property {Array<[string, string]>} files path and text
 * @property {number[]} order keys that permute the files and the guardrails a second time
 * @property {boolean[]} placement a second choice of guardrail file for each guardrail
 */

/** @type {fc.Arbitrary<TreeCase>} */
export const treeCase = fc.record({
  guardrails: fc.uniqueArray(
    fc.record({
      n: fc.integer({ min: 0, max: 9 }),
      token: fc.constantFrom(...TOKENS),
      dir: fc.constantFrom(...DIRS),
      state: fc.constantFrom(/** @type {const} */ ('observe'), /** @type {const} */ ('enforce')),
      generated: fc.boolean(),
    }),
    { minLength: 1, maxLength: 4, selector: (g) => g.n },
  ).map((list) => list.map(({ n, ...g }) => ({ id: `S2-P-${n}`, ...g }))),
  files: fc.uniqueArray(
    fc.tuple(
      fc.constantFrom(...DIRS).chain((d) => fc.stringMatching(/^[a-z]{1,4}$/).map((name) => `${d}/${name}.txt`)),
      fc.array(fc.constantFrom(...TOKENS, 'plain', ''), { maxLength: 4 }).map((words) => `${words.join('\n')}\n`),
    ),
    { minLength: 1, maxLength: 6, selector: (f) => f[0] },
  ),
  order: fc.array(fc.integer(), { minLength: 1, maxLength: 12 }),
  placement: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
});

/**
 * @template T
 * @param {readonly T[]} items
 * @param {readonly number[]} keys
 * @returns {T[]}
 */
export function permute(items, keys) {
  return items.map((v, i) => ({ v, k: keys[i % keys.length] ?? 0, i })).sort((a, b) => a.k - b.k || b.i - a.i).map((p) => p.v);
}

/**
 * A repository without a commit for the case: the guardrails in the file that `generated` names,
 * the files written in the given order.
 * @param {TreeCase} c
 * @param {{ reorder: boolean }} opts reorder: write the files and list the guardrails in the second order, and use the second placement
 */
export function treeRepo(c, { reorder }) {
  return createRepo((m) => {
    const records = c.guardrails.map((g, i) => {
      const generated = reorder ? Boolean(c.placement[i % c.placement.length]) : g.generated;
      const record = { ...engineGuardrail(), id: g.id, state: g.state, proof: decision(g.id, 'no-vendor'), scope: [`${g.dir}/**`], check: { engine: 'pattern', options: { pattern: `\\b${g.token}\\b` } }, instead: `remove ${g.token}` };
      return { record, generated };
    });
    const pick = (/** @type {boolean} */ generated) => records.filter((r) => r.generated === generated).map((r) => r.record).sort((a, b) => (a.id < b.id ? -1 : 1));
    m.guardrails = pick(false);
    const inGenerated = pick(true);
    m.generated = inGenerated.length > 0 ? inGenerated : null;
    /** @type {Array<[string, string]>} */
    const files = [...c.files];
    for (const g of c.guardrails) {
      files.push([`.square2/fixtures/${g.id}/bad/${g.dir}/f.txt`, `${g.token}\n`], [`.square2/fixtures/${g.id}/good/${g.dir}/f.txt`, 'plain\n']);
    }
    const ordered = reorder ? permute(files, c.order) : files;
    m.files = { [ANCHORS]: /** @type {string} */ (m.files[ANCHORS]), ...Object.fromEntries(ordered) };
  }, { commit: false });
}

/**
 * @typedef {object} RegistryCase
 * @property {Array<{ lines: string[] }>} registries the source lines of each registry
 * @property {number} touch an index into the tracked paths, for the generator that writes into the checkout
 * @property {number} writer which registry writes into the checkout
 */

/** @type {fc.Arbitrary<RegistryCase>} */
export const registryCase = fc.record({
  registries: fc.array(fc.record({ lines: fc.array(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 1, maxLength: 3 }) }), { minLength: 1, maxLength: 3 }),
  touch: fc.nat(),
  writer: fc.nat(),
});

/**
 * @param {number} i
 * @param {string | null} touch a tracked path that the generator also writes, relative to the checkout
 * @returns {string} a generator that writes one output for each line of gen/s<i>.txt
 */
function lineGenerator(i, touch) {
  const extra = touch === null ? '' : `writeFileSync(${JSON.stringify(touch)}, 'touched by a generator\\n');\n`;
  return `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const out = process.argv[2];
mkdirSync(join(out, 'r${i}'), { recursive: true });
readFileSync('gen/s${i}.txt', 'utf8').split('\\n').filter(Boolean).forEach((line, j) => writeFileSync(join(out, 'r${i}', 'item-' + j + '.txt'), line.toUpperCase() + '\\n'));
${extra}`;
}

/**
 * A committed repository with ARCH-REGISTRY and the registries of the case. With `writes`, the
 * generator of registry `writer` also writes one tracked path, chosen by `touch`.
 * @param {RegistryCase} c
 * @param {{ writes: boolean }} opts
 * @returns {{ repo: ReturnType<typeof createRepo>, touched: string | null }}
 */
export function registryRepo(c, { writes }) {
  /** @type {string | null} */
  let touched = null;
  const repo = createRepo((m) => {
    withArchitecture(m);
    const arch = /** @type {Record<string, any>} */ (m.architecture);
    m.guardrails = [engineGuardrail(), builtin(REGISTRY)];
    /** @type {Record<string, string>} */
    const files = {};
    arch.registries = c.registries.map((r, i) => {
      files[`gen/s${i}.txt`] = `${r.lines.join('\n')}\n`;
      r.lines.forEach((line, j) => { files[`r${i}/item-${j}.txt`] = `${line.toUpperCase()}\n`; });
      return { id: `reg-${i}`, sources: [`gen/s${i}.txt`, `gen/g${i}.mjs`], generator: { argv: ['node', `gen/g${i}.mjs`, '{out}'] }, outputs: [`r${i}/*.txt`], why: `registry ${i}`, decided_by: LAYOUT };
    });
    const writer = c.writer % c.registries.length;
    const tracked = [...Object.keys(m.files), ...Object.keys(files), ...c.registries.map((_, i) => `gen/g${i}.mjs`)].sort();
    if (writes) touched = /** @type {string} */ (tracked[c.touch % tracked.length]);
    c.registries.forEach((_, i) => { files[`gen/g${i}.mjs`] = lineGenerator(i, writes && i === writer ? touched : null); });
    Object.assign(m.files, files);
  });
  return { repo, touched };
}
