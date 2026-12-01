import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { BUILTIN_IDS, ENGINES, STATES } from '../../src/model/guardrails.mjs';
import { MODEL_FILES, formatModelFile, modelDigest, readModelTexts } from '../../src/model/load.mjs';

const TODAY = '2026-11-30';
const segment = fc.stringMatching(/^[A-Za-z0-9]{1,6}$/);
const text = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ,.é漢-]{0,30}$/).map((s) => s.trim() || 'x');
const glob = fc.constantFrom('src/**', 'apps/*/src/**/*.ts', 'lib/{a,b}/*.mjs', 'docs/[a-z]*.md', 'x/?.js', 'pkg/**/index.ts');
const globs = fc.uniqueArray(glob, { minLength: 1, maxLength: 3 });
const engineId = fc.tuple(fc.constantFrom('S2', 'SQ', 'app', 'X1'), fc.array(segment, { minLength: 1, maxLength: 3 })).map(([head, rest]) => [head, ...rest].join('-'));
const proof = fc.oneof(
  fc.constant(null),
  fc.record({ kind: fc.constant('decision'), anchor: fc.tuple(fc.constantFrom('docs/decisions.md', 'docs/a b.md'), segment).map(([f, id]) => `${f}#${id}`) }),
  fc.record({ kind: fc.constant('failure'), commit: fc.oneof(fc.stringMatching(/^[0-9a-f]{7,40}$/), fc.stringMatching(/^[0-9a-f]{41,64}$/)), replay: segment.map((s) => `.square2/replay/${s}.json`) }),
);
const common = {
  state: fc.constantFrom(...STATES),
  layer: fc.constantFrom('author', 'gate', 'tests', 'review', 'human'),
  class: fc.constantFrom('invariant', 'crutch'),
  level: fc.integer({ min: 1, max: 4 }),
  owner: text,
  law: text,
  proof,
};
const optionalTexts = { retire_when: text, note: text, measure: text };

const engineGuardrail = fc.record({
  id: engineId,
  kind: fc.constant('engine'),
  ...common,
  check: fc.oneof(
    fc.record({ engine: fc.constantFrom(...ENGINES.filter((e) => e !== 'pattern')), options: fc.dictionary(segment, fc.oneof(fc.integer(), text, fc.boolean())) }, { requiredKeys: ['engine'] }),
    fc.record({ engine: fc.constantFrom('command', 'eslint', 'depcruise'), options: fc.record({ rules: fc.array(fc.record({ id: segment, n: fc.integer() })) }) }),
    fc.record({ engine: fc.constant('pattern'), options: fc.record({ pattern: fc.constantFrom('vendor', '^import .* from', 'TODO\\b'), flags: fc.constantFrom('i', 'm', '') }, { requiredKeys: ['pattern'] }) }),
  ),
  scope: globs,
  exclude: globs,
  instead: text,
  ...optionalTexts,
}, { requiredKeys: ['id', 'kind', 'state', 'layer', 'class', 'level', 'owner', 'law', 'proof', 'check', 'scope', 'instead'] });

const builtinGuardrail = fc.record({ id: fc.constantFrom(...BUILTIN_IDS), kind: fc.constant('builtin'), ...common, instead: text, ...optionalTexts }, { requiredKeys: ['id', 'kind', 'state', 'layer', 'class', 'level', 'owner', 'law', 'proof'] });

const externalGuardrail = fc.record({
  id: engineId.map((id) => `ext-${id}`),
  kind: fc.constant('external'),
  ...common,
  check: fc.record({ external: fc.constantFrom('build', 'process', 'prose', 'review', 'test', 'type'), command: text }, { requiredKeys: ['external'] }),
  ...optionalTexts,
}, { requiredKeys: ['id', 'kind', 'state', 'layer', 'class', 'level', 'owner', 'law', 'proof', 'check'] });

const DECISION = { kind: 'decision', anchor: 'docs/decisions.md#law' };

/**
 * A guardrail that the tool runs sits in the layer gate, and one that runs has a proof.
 * @param {Record<string, any>} g
 * @returns {Record<string, any>}
 */
function settle(g) {
  const out = { ...g };
  if (g.kind !== 'external') out.layer = 'gate';
  if ((g.state === 'observe' || g.state === 'enforce') && g.proof === null) out.proof = DECISION;
  return out;
}

const guardrails = fc.uniqueArray(fc.oneof(engineGuardrail, builtinGuardrail, externalGuardrail), { selector: (g) => g.id, maxLength: 8 }).map((list) => list.map(settle));

const smallId = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);
const anchor = fc.constantFrom('docs/decisions.md#layout', 'docs/a b.md#units');
const why = { why: text, decided_by: anchor };
const record = (/** @type {Record<string, fc.Arbitrary<unknown>>} */ fields) => fc.record({ ...fields, ...why });
const freeData = fc.letrec((tie) => ({
  value: fc.oneof({ depthSize: 'small' }, fc.integer(), text, fc.boolean(), fc.array(tie('value'), { maxLength: 3 }), fc.array(fc.record({ id: smallId, n: fc.integer() }), { maxLength: 4 }), fc.dictionary(smallId, tie('value'), { maxKeys: 3 })),
})).value;

const architecture = fc.record({
  layerIds: fc.uniqueArray(smallId, { minLength: 1, maxLength: 4 }),
  imports: fc.array(fc.array(fc.nat(), { maxLength: 3 }), { minLength: 4, maxLength: 4 }),
  units: fc.uniqueArray(fc.tuple(smallId, fc.nat(), fc.boolean()), { selector: (u) => u[0], minLength: 1, maxLength: 4 }),
  observe: fc.uniqueArray(fc.tuple(smallId, freeData), { selector: (e) => e[0], maxLength: 3 }),
  registries: fc.uniqueArray(smallId, { maxLength: 3 }),
  owners: fc.uniqueArray(fc.tuple(smallId, globs), { selector: (o) => o[0], maxLength: 2 }),
  whys: fc.array(record({}), { minLength: 8, maxLength: 8 }),
}).map(({ layerIds, imports, units, observe, registries, owners, whys }) => {
  const w = (/** @type {number} */ i) => /** @type {Record<string, unknown>} */ (whys[i % whys.length]);
  return {
    schema_version: 2,
    workspaces: [{ id: 'ws', kind: 'pnpm', dir: '.', root: 'aggregator', ...w(0) }, { id: 'dirs', kind: 'directories', glob: 'pkg/*', ...w(1) }],
    layers: layerIds.map((id, i) => ({ id, may_import: [...new Set((imports[i] ?? []).map((n) => /** @type {string} */ (layerIds[n % layerIds.length])))], ...w(i) })),
    units: units.map(([id, n], i) => ({ id, path: `pkg/${id}`, kind: 'package', layer: layerIds[n % layerIds.length], language: 'ts', runtime: 'shared', member_of: ['ws'], ...w(i + 2) })),
    zones: units.filter(([, , zone]) => zone).map(([id], i) => ({ id: `zone-${id}`, unit: id, role: 'entry', paths: [`pkg/${id}/src/**`], ...w(i + 3) })),
    edges: { source: 'docs/edges.md', forbid: [], observe: observe.map(([id, extension], i) => ({ id, extension: { data: extension }, ...w(i + 4) })), ...w(5) },
    stores: [],
    registries: registries.map((id, i) => ({ id, sources: ['gen/x.mjs'], generator: { argv: ['node', 'gen/x.mjs', '{out}'] }, outputs: [`out/${id}/*.txt`], ...w(i + 6) })),
    reserved: [],
    journeys: { dir: 'journeys', pattern: '*.md', status: 'planned', ...w(7) },
    owners: owners.map(([id, review], i) => ({ id, who: 'team', review_required: review, ...w(i) })),
    generated_marker: { lines: 5, patterns: [{ kind: 'hash', files: ['**/*.txt'], regex: '^#' }], names: [], prospective: [], exclude: [], block_begin: 'b', block_end: 'e', ...w(1) },
  };
});

const review = fc.record({
  schema_version: fc.constant(2),
  language: fc.constantFrom('auto', 'en', 'zh'),
  notify: fc.array(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), { maxLength: 2 }),
  max_new_issues_per_run: fc.nat({ max: 20 }),
  reviewers: fc.array(fc.record({ family: text, provider: text, model: text }, { requiredKeys: ['family', 'model'] }), { maxLength: 2 }),
  risk_paths: fc.uniqueArray(glob, { maxLength: 2 }),
  exclude: fc.uniqueArray(glob, { maxLength: 2 }),
  max_findings: fc.integer({ min: 1, max: 50 }),
  skip_note: fc.boolean(),
  budget: fc.oneof(fc.constant(false), fc.record({ monthly_minutes: fc.integer({ min: 1, max: 9000 }), workflows: fc.array(text, { minLength: 1, maxLength: 2 }) }, { requiredKeys: [] })),
  trailers: fc.record({ author: fc.array(fc.constantFrom('Co-Authored-By', 'Reviewed-by'), { maxLength: 2 }) }, { requiredKeys: [] }),
  triage_patterns: fc.uniqueArray(text, { maxLength: 3 }),
  price: fc.record({ input: fc.double({ min: 0, max: 100, noNaN: true }), cached: fc.nat(), output: fc.integer({ min: 0, max: 99 }), currency: fc.constantFrom('USD', 'EUR') }, { requiredKeys: ['input', 'cached', 'output'] }),
}, { requiredKeys: ['schema_version'] });

const policy = fc.record({
  schema_version: fc.constant(2),
  branch: fc.constantFrom('main', 'dev'),
  approvers: fc.uniqueArray(fc.stringMatching(/^[a-z][a-z0-9-]{0,10}$/), { minLength: 1, maxLength: 3 }),
  protected: globs,
  watched: fc.uniqueArray(fc.constantFrom('package.json#/scripts', 'a.json#', 'b/c.json#/x/0'), { maxLength: 2 }),
  max_exception_ttl_days: fc.integer({ min: 1, max: 365 }),
  generated: fc.uniqueArray(glob, { maxLength: 2 }),
  engines: fc.dictionary(fc.constantFrom(...ENGINES), fc.record({ config: fc.constantFrom('a.json', 'cfg/x.mjs'), command: fc.array(text, { minLength: 1, maxLength: 3 }) }, { requiredKeys: [] }), { maxKeys: 2 }),
  vendored_path: fc.constantFrom(null, 'tools/square2'),
  anchors: fc.uniqueArray(fc.constantFrom('docs/decisions.md', 'docs/a b.md', 'adr/**'), { maxLength: 2 }),
  commands: fc.record({ check: text, generate: text }),
  enforcement_file: fc.constantFrom(null, 'AGENTS.md'),
}, { requiredKeys: ['schema_version', 'branch', 'approvers', 'protected', 'max_exception_ttl_days', 'vendored_path'] });

/**
 * @param {unknown} value
 * @param {() => number} rand
 * @returns {unknown} the same value with the keys of every object in another order
 */
function shuffleKeys(value, rand) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => shuffleKeys(v, rand));
  const entries = Object.entries(value);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [entries[i], entries[j]] = [/** @type {[string, unknown]} */ (entries[j]), /** @type {[string, unknown]} */ (entries[i])];
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, shuffleKeys(v, rand)]));
}

/** @param {number} seed */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {Record<string, unknown>} p
 * @param {Array<Record<string, unknown>>} list
 * @param {boolean[]} split true: the record goes to guardrails.generated.json
 * @param {number} seed
 * @param {{ architecture?: Record<string, unknown> | null, review?: Record<string, unknown> | null }} [docs]
 */
function texts(p, list, split, seed, docs = {}) {
  const rand = prng(seed);
  const hand = list.filter((_, i) => !split[i]);
  const generated = list.filter((_, i) => split[i]);
  return {
    policy: formatModelFile(shuffleKeys(p, rand)),
    guardrails: formatModelFile(shuffleKeys({ schema_version: 2, guardrails: hand }, rand)),
    generated: generated.length > 0 ? formatModelFile(shuffleKeys({ schema_version: 2, guardrails: generated }, rand)) : null,
    architecture: docs.architecture ? formatModelFile(shuffleKeys(docs.architecture, rand)) : null,
    review: docs.review ? formatModelFile(shuffleKeys(docs.review, rand)) : null,
  };
}

const plain = (/** @type {any} */ v) => JSON.parse(JSON.stringify(v));

const modelArb = fc.record({
  policy: policy.map(plain),
  guardrails: guardrails.map(plain),
  splitA: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
  splitB: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
  seedA: fc.integer(),
  seedB: fc.integer(),
  architecture: fc.option(architecture.map(plain), { nil: null }),
  review: fc.option(review.map(plain), { nil: null }),
});

test('P17: parsing the canonical text gives the same model; writing is idempotent; the digest ignores key order and the file of a record', () => {
  fc.assert(fc.property(modelArb, ({ policy: p, guardrails: list, splitA, splitB, seedA, seedB }) => {
    const a = texts(p, list, splitA, seedA);
    const parsedA = readModelTexts(a, { today: TODAY });
    assert.deepEqual(parsedA.diagnostics, []);
    assert.deepEqual(parsedA.guardrails, [...list].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)));

    for (const t of [a.policy, a.guardrails, a.generated]) {
      if (t !== null) assert.equal(formatModelFile(JSON.parse(t)), t);
    }

    const again = {
      policy: formatModelFile(parsedA.policy),
      guardrails: formatModelFile({ schema_version: 2, guardrails: parsedA.guardrails }),
      architecture: parsedA.architecture === null ? null : formatModelFile(parsedA.architecture),
      review: parsedA.review === null ? null : formatModelFile(parsedA.review),
    };
    assert.equal(formatModelFile(JSON.parse(again.policy)), again.policy);
    const parsedAgain = readModelTexts(again, { today: TODAY });
    assert.deepEqual(parsedAgain.diagnostics, []);
    assert.deepEqual(parsedAgain.policy, parsedA.policy);
    assert.deepEqual(parsedAgain.guardrails, parsedA.guardrails);

    const b = texts(p, list, splitB, seedB);
    const parsedB = readModelTexts(b, { today: TODAY });
    assert.deepEqual(parsedB.diagnostics, []);
    const digest = modelDigest(parsedA);
    assert.equal(modelDigest(parsedB), digest);
    assert.equal(modelDigest(parsedAgain), digest);
    assert.equal(modelDigest({ ...parsedA, guardrails: [...parsedA.guardrails].reverse() }), digest);
  }), { numRuns: 150 });
});

test('P17 with architecture and review documents: the round trip, idempotent writing, and a digest that ignores key order and the file of a record', () => {
  fc.assert(fc.property(modelArb, ({ policy: p, guardrails: list, splitA, splitB, seedA, seedB, architecture: arch, review: rev }) => {
    const a = texts(p, list, splitA, seedA, { architecture: arch, review: rev });
    const parsedA = readModelTexts(a, { today: TODAY });
    assert.deepEqual(parsedA.diagnostics, []);
    assert.deepEqual(parsedA.guardrails, [...list].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)));
    assert.ok(parsedA.guardrails.every((g) => !(g.state === 'observe' || g.state === 'enforce') || g.proof !== null));
    assert.deepEqual(parsedA.architecture, arch === null ? null : JSON.parse(formatModelFile(arch)));
    assert.deepEqual(parsedA.review, rev);
    for (const t of Object.values(a)) {
      if (t !== null) assert.equal(formatModelFile(JSON.parse(t)), t);
    }
    const again = {
      policy: formatModelFile(parsedA.policy),
      guardrails: formatModelFile({ schema_version: 2, guardrails: parsedA.guardrails }),
      architecture: parsedA.architecture === null ? null : formatModelFile(parsedA.architecture),
      review: parsedA.review === null ? null : formatModelFile(parsedA.review),
    };
    for (const t of Object.values(again)) {
      if (t !== null) assert.equal(formatModelFile(JSON.parse(t)), t);
    }
    const parsedAgain = readModelTexts(again, { today: TODAY });
    assert.deepEqual(parsedAgain.diagnostics, []);
    assert.deepEqual(parsedAgain.architecture, parsedA.architecture);
    assert.deepEqual(parsedAgain.review, parsedA.review);
    const parsedB = readModelTexts(texts(p, list, splitB, seedB, { architecture: arch, review: rev }), { today: TODAY });
    assert.deepEqual(parsedB.diagnostics, []);
    const digest = modelDigest(parsedA);
    assert.equal(modelDigest(parsedB), digest);
    assert.equal(modelDigest(parsedAgain), digest);
  }), { numRuns: 120 });
});

test('P17: the digest ignores the key order of the architecture and changes when one of its values changes', () => {
  const withArchitecture = fc.record({ base: modelArb, architecture: architecture.map(plain), seedB: fc.integer(), pick: fc.nat() });
  fc.assert(fc.property(withArchitecture, ({ base, architecture: arch, seedB, pick }) => {
    const parsedA = readModelTexts(texts(base.policy, base.guardrails, base.splitA, base.seedA, { architecture: arch }), { today: TODAY });
    const parsedB = readModelTexts(texts(base.policy, base.guardrails, base.splitB, seedB, { architecture: arch }), { today: TODAY });
    assert.deepEqual(parsedA.diagnostics, []);
    assert.deepEqual(parsedB.diagnostics, []);
    const digest = modelDigest(parsedA);
    assert.equal(modelDigest(parsedB), digest);
    const changed = JSON.parse(JSON.stringify(parsedA.architecture));
    const layer = changed.layers[pick % changed.layers.length];
    layer.why = `${layer.why}!`;
    assert.notEqual(modelDigest({ ...parsedA, architecture: changed }), digest);
    const unit = JSON.parse(JSON.stringify(parsedA.architecture));
    unit.units[pick % unit.units.length].runtime = 'browser';
    assert.notEqual(modelDigest({ ...parsedA, architecture: unit }), digest);
  }), { numRuns: 60 });
});

test('P17: a changed value changes the digest', () => {
  fc.assert(fc.property(modelArb, ({ policy: p, guardrails: list, splitA, seedA }) => {
    const parsed = readModelTexts(texts(p, list, splitA, seedA), { today: TODAY });
    const digest = modelDigest(parsed);
    assert.notEqual(modelDigest({ ...parsed, policy: { ...parsed.policy, branch: `${parsed.policy.branch}-x` } }), digest);
    if (parsed.guardrails.length > 0) {
      const [first, ...rest] = parsed.guardrails;
      assert.notEqual(modelDigest({ ...parsed, guardrails: [{ .../** @type {any} */ (first), law: `${first?.law}!` }, ...rest] }), digest);
    }
  }), { numRuns: 50 });
});

test('the fixed file names', () => {
  assert.deepEqual(Object.values(MODEL_FILES), [
    '.square2/policy.json', '.square2/guardrails.json', '.square2/guardrails.generated.json', '.square2/architecture.json',
    '.square2/review.json', '.square2/baseline.json', '.square2/exceptions.json', '.square2/approvals.json', '.square2/lock.json',
  ]);
  assert.ok(Object.isFrozen(MODEL_FILES));
});
