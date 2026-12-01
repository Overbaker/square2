import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { directoriesOf, generationOrder, normalizePath, structureProblems, unitOf } from '../../src/model/architecture.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { ANCHORS, ENGINE_ID, LAYOUT, TODAY, cleanup, createRepo, withArchitecture } from '../support/model-fixture.mjs';

after(cleanup);

/**
 * @param {(a: Record<string, any>, m: import('../support/model-fixture.mjs').ModelSpec) => void} edit
 * @returns {Promise<string[]>}
 */
async function diagnosticsOf(edit) {
  const repo = createRepo((m) => {
    withArchitecture(m);
    edit(/** @type {Record<string, any>} */ (m.architecture), m);
  });
  return (await loadModel(repo.root, { today: TODAY })).diagnostics;
}

/**
 * @param {string[]} lines
 * @param {string} needle
 */
function assertLine(lines, needle) {
  assert.ok(lines.some((l) => l.startsWith('[S2-MODEL] .square2/') && l.includes(needle)), `${needle} not in\n${lines.join('\n')}`);
}

test('the base architecture is valid', async () => {
  assert.deepEqual(await diagnosticsOf(() => {}), []);
});

test('globs: a dead glob names its field; a malformed glob stops the other checks', async () => {
  const lines = await diagnosticsOf((a) => {
    a.zones[0].paths.push('src/missing/**');
    a.registries[0].sources.push('docs');
  });
  assertLine(lines, '.square2/architecture.json registries/reg-items sources "docs" matches no file');
  assertLine(lines, 'zones/zone-app-entry paths "src/missing/**" matches no file');
  const malformed = await diagnosticsOf((a) => { a.registries[0].outputs = ['out/[z-a].txt']; });
  assertLine(malformed, 'registries/reg-items outputs glob "out/[z-a].txt" is malformed');
});

test('policy globs must match a file', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['.square2/**', 'nothing/**'];
    m.policy.watched = ['package.json#/scripts'];
  });
  const lines = (await loadModel(repo.root, { today: TODAY })).diagnostics;
  assertLine(lines, '.square2/policy.json policy protected "nothing/**" matches no file');
  assertLine(lines, '.square2/policy.json policy watched "package.json" matches no file');
});

test('structure: references, duplicates and order', async () => {
  /** @type {Array<[(a: Record<string, any>) => void, string]>} */
  const variants = [
    [(a) => { a.layers.push({ id: 'zzz', may_import: ['nope'], why: 'x', decided_by: LAYOUT }); }, 'layers/zzz may_import names unknown layer nope'],
    [(a) => { a.units[0].layer = 'nope'; }, 'units/unit-app names unknown layer nope'],
    [(a) => { a.units[0].member_of = ['nope']; }, 'units/unit-app member_of names unknown workspace nope'],
    [(a) => { a.units[0].entrypoints = { '.': 'nope' }; }, 'units/unit-app entrypoint . names zone nope, which is no zone of the unit'],
    [(a) => { a.zones[0].unit = 'nope'; }, 'zones/zone-app-entry names unknown unit nope'],
    [(a) => { a.zones[0].paths = ['gen/items.mjs']; }, 'zones/zone-app-entry matches gen/items.mjs, which lies outside unit unit-app'],
    [(a) => { a.edges.forbid.push({ ...a.edges.forbid[0] }); }, `edges/forbid/${ENGINE_ID} is declared twice`],
    [(a) => { a.edges.forbid[0].id = 'S2-GATE-OFF'; }, 'edges/forbid/S2-GATE-OFF names no guardrail'],
    [(a) => { a.edges.observe = [{ id: ENGINE_ID, why: 'x', decided_by: LAYOUT }]; }, `edges/observe/${ENGINE_ID} is also declared in edges/forbid`],
    [(a) => { a.stores.push({ id: 'store-a', kind: 'sqlite-file', owner: { unit: 'unit-app', file: 'gen/items.mjs' }, schema: ['gen/items.mjs'], writers: [], why: 'x', decided_by: LAYOUT }); }, 'stores/store-a owner file gen/items.mjs lies outside its owner unit unit-app'],
    [(a) => { a.stores.push({ id: 'store-a', kind: 'blob', owner: { unit: 'unit-app', file: 'src/app.ts' }, schema: ['src/app.ts'], writers: ['nope'], why: 'x', decided_by: LAYOUT }); }, 'stores/store-a writer names unknown zone nope'],
    [(a) => { a.registries[0].generator.argv = ['node', 'gen/items.mjs', '.']; }, 'registries/reg-items generator has no {out} argument'],
    [(a) => { a.registries[0].after = ['nope']; a.registries[0].inputs = 'out'; }, 'registries/reg-items after names unknown registry nope'],
    [(a) => { a.registries.push({ ...a.registries[0], id: 'reg-more', sources: ['gen/items.mjs'], outputs: ['out/item-*.txt'], after: ['reg-items'] }); }, 'registries/reg-more has "after" but does not say where it reads those outputs'],
    [(a) => { a.registries.push({ ...a.registries[0], id: 'reg-more', outputs: ['out/item-*.txt'] }); }, 'registries reg-items and reg-more both claim 1 tracked file(s), first out/item-0.txt'],
    [(a) => { a.reserved.push({ id: 'migration', dir: 'src', pattern: '([', feeds: 'x', why: 'x', decided_by: LAYOUT }); }, 'reserved/migration pattern is not a valid regular expression'],
    [(a) => { a.reserved.push({ id: 'migration', dir: 'src', pattern: '^[0-9]+\\.sql$', feeds: 'x', why: 'x', decided_by: LAYOUT }); }, 'reserved/migration pattern ^[0-9]+\\\\.sql$ in "src" matches no file'],
    [(a) => { a.workspaces[0].root = undefined; }, 'workspaces/pnpm is of kind pnpm and does not declare root (aggregator or unit)'],
    [(a) => { a.workspaces.push({ id: 'tools', kind: 'directories', glob: 'gen', root: 'unit', why: 'x', decided_by: LAYOUT }); }, 'workspaces/tools is of kind directories, and only a workspace of kind pnpm or uv declares root'],
    [(a) => { a.workspaces[0].root = 'both'; }, '/workspaces/0/root must be one of'],
    [(a) => { a.layers[0].decided_by = `${ANCHORS}#no-such-id`; }, 'layers/lib decided_by names #no-such-id, but docs/decisions.md has no line <a id="no-such-id"></a>'],
    [(a) => { a.layers[0].failure_commit = 'deadbeefdeadbeef'; }, 'layers/lib failure_commit commit deadbeefdeadbeef does not resolve in the history of HEAD'],
    [(a) => { a.generated_marker.prospective = ['**/*_gen.*']; }, 'generated_marker prospective "**/*_gen.*" is no glob of the patterns files or names'],
    [(a) => { a.generated_marker.names = ['**/*_generated.*']; }, 'generated_marker selector "**/*_generated.*" matches no file'],
    [(a) => { a.integration_branch = 'main'; }, '/integration_branch is not an allowed property'],
    [(a) => { a.guardrails = {}; }, '/guardrails is not an allowed property'],
  ];
  for (const [edit, expected] of variants) assertLine(await diagnosticsOf(edit), expected);
});

test('the old provenance key born_from is an unknown key, as every unknown key is', async () => {
  const lines = await diagnosticsOf((a) => { a.layers[0].born_from = 'deadbeefdeadbeef'; });
  assertLine(lines, '/layers/0/born_from is not an allowed property');
  assert.ok(lines.every((l) => l.startsWith('[S2-MODEL] ')), lines.join('\n'));
});

test('records out of order in the architecture are not canonical', async () => {
  const repo = createRepo(withArchitecture);
  const a = /** @type {Record<string, any>} */ (repo.model.architecture);
  a.layers.unshift({ id: 'zzz', may_import: [], why: 'x', decided_by: LAYOUT });
  repo.put('.square2/architecture.json', `${JSON.stringify(a, null, 2)}\n`);
  assertLine((await loadModel(repo.root, { today: TODAY })).diagnostics, '.square2/architecture.json is not in canonical form: /layers lists lib after zzz');
});

test('cycles through "after" are found', () => {
  const regs = [
    { id: 'a', after: ['b'] },
    { id: 'b', after: ['a'] },
  ];
  assert.throws(() => generationOrder(regs), /cycle/);
  assert.deepEqual(generationOrder([{ id: 'b' }, { id: 'a', after: ['b'] }, { id: 'c' }]).map((r) => r.id), ['b', 'a', 'c']);
});

test('an edge names a guardrail in enforce', () => {
  const m = /** @type {any} */ ({
    workspaces: [], layers: [], units: [], zones: [], stores: [], registries: [], reserved: [], owners: [],
    edges: { forbid: [{ id: 'S2-A-B' }] }, journeys: { pattern: '*.md' }, generated_marker: { patterns: [], names: [], exclude: [] },
  });
  assert.deepEqual(structureProblems(m, { files: [], tracked: [], guardrails: [{ id: 'S2-A-B', state: 'observe' }] }), ['edges/forbid/S2-A-B names a guardrail in observe, not in enforce']);
  assert.deepEqual(structureProblems(m, { files: [], tracked: [], guardrails: [{ id: 'S2-A-B', state: 'enforce' }] }), []);
});

test('unitOf takes the most specific unit; normalizePath and directoriesOf', () => {
  const units = [{ id: 'kit', path: 'tools/kit' }, { id: 'driver', path: 'tools/kit/driver' }];
  assert.equal(unitOf(units, 'tools/kit/driver/dev.c')?.id, 'driver');
  assert.equal(unitOf(units, 'tools/kit/run.mjs')?.id, 'kit');
  assert.equal(unitOf(units, 'tools/kitchen/x')?.id, undefined);
  assert.equal(normalizePath('./a\\b/../c'), 'a/c');
  assert.deepEqual([...directoriesOf(['a/b/c.txt', 'd.txt'])].sort(), ['a', 'a/b']);
});
