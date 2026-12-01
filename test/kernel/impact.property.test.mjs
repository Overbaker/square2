import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { matchGlob } from '../../src/base/glob.mjs';
import { unitOf } from '../../src/model/architecture.mjs';
import { chooseJourneys } from '../../src/kernel/impact.mjs';

const SEGMENTS = ['a', 'b', 'c', 'src', 'lib'];
const segment = fc.constantFrom(...SEGMENTS);
const path = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join('/'));
const glob = fc.tuple(fc.array(fc.constantFrom(...SEGMENTS, '*'), { minLength: 0, maxLength: 2 }), fc.constantFrom('**', '*', 'src', 'a')).map(([head, tail]) => [...head, tail].join('/'));

const unitsArb = fc.uniqueArray(path, { minLength: 0, maxLength: 4 }).map((paths) => paths.map((p, i) => ({ id: `unit-${i}`, path: p })));

const modelArb = unitsArb.chain((units) => {
  const ids = units.map((u) => u.id);
  const someIds = ids.length ? fc.uniqueArray(fc.constantFrom(...ids), { maxLength: ids.length }) : fc.constant(/** @type {string[]} */ ([]));
  const journey = fc.record({ covers: fc.array(glob, { minLength: 1, maxLength: 3 }), units: someIds, consumes: someIds, active: fc.boolean() });
  const zone = fc.record({ paths: fc.array(glob, { minLength: 1, maxLength: 2 }) });
  return fc.record({
    units: fc.constant(units),
    zones: fc.array(zone, { maxLength: 3 }).map((zs) => zs.map((z, i) => ({ id: `zone-${i}`, ...z }))),
    journeys: fc.array(journey, { minLength: 1, maxLength: 5 }).map((js) => js.map((j, i) => ({
      id: `j${i}`,
      file: `journeys/j${i}.md`,
      status: /** @type {'active' | 'planned'} */ (j.active ? 'active' : 'planned'),
      hermetic: ['prove'],
      covers: [...new Set(j.covers)].sort(),
      units: [...j.units].sort(),
      consumes: [...j.consumes].sort(),
      zones: /** @type {string[]} */ ([]),
      stores: /** @type {string[]} */ ([]),
    }))),
    paths: fc.uniqueArray(path, { maxLength: 5 }),
  });
});

test('P16: the selection holds every journey whose globs match a changed path, and an unknown path selects all', () => {
  fc.assert(fc.property(modelArb, (m) => {
    const side = { units: m.units, zones: m.zones, stores: [] };
    const chosen = chooseJourneys({ sides: [side], journeys: m.journeys, paths: m.paths });
    const ids = chosen.journeys.map((j) => j.id);
    for (const j of m.journeys) {
      if (m.paths.some((p) => j.covers.some((g) => matchGlob(p, g)))) assert.ok(ids.includes(j.id), `${j.id} covers a changed path`);
    }
    if (m.paths.some((p) => unitOf(m.units, p) === undefined)) {
      assert.equal(chosen.all, true);
      assert.deepEqual(ids, m.journeys.map((j) => j.id));
    }
    assert.deepEqual(ids, [...ids].sort());
    const again = chooseJourneys({ sides: [side], journeys: m.journeys, paths: [...m.paths].reverse() });
    assert.deepEqual(again, chosen);
  }), { numRuns: 400 });
});

test('P16: adding a changed path never removes a journey from the selection', () => {
  fc.assert(fc.property(modelArb, path, (m, extra) => {
    const side = { units: m.units, zones: m.zones, stores: [] };
    const before = chooseJourneys({ sides: [side], journeys: m.journeys, paths: m.paths }).journeys.map((j) => j.id);
    const after = chooseJourneys({ sides: [side], journeys: m.journeys, paths: [...m.paths, extra] }).journeys.map((j) => j.id);
    for (const id of before) assert.ok(after.includes(id), id);
  }), { numRuns: 300 });
});

/**
 * @param {ReadonlyArray<{ id: string, path: string }>} units
 * @param {string} p
 * @returns {string | undefined} the id of the innermost unit that holds the path
 */
function innermost(units, p) {
  let best;
  for (const u of units) if ((p === u.path || p.startsWith(`${u.path}/`)) && (!best || u.path.length > best.path.length)) best = u;
  return best?.id;
}

/**
 * A plain selection over the union of the sides, written apart from the code under test.
 * @param {any[]} sides
 * @param {import('../../src/kernel/impact.mjs').Declared[]} journeys
 * @param {string[]} paths
 * @param {Map<string, Set<string>>} dependents
 * @returns {{ all: boolean, ids: string[] }}
 */
function reference(sides, journeys, paths, dependents) {
  const owned = new Set(journeys.flatMap((j) => j.units));
  let all = false;
  const picked = new Set();
  for (const p of paths) {
    const units = new Set(sides.map((s) => innermost(s.units, p)).filter((id) => id !== undefined));
    if (units.size === 0) all = true;
    const affected = new Set(units);
    const queue = [...units];
    while (queue.length) for (const next of dependents.get(/** @type {string} */ (queue.shift())) ?? []) if (!affected.has(next)) { affected.add(next); queue.push(next); }
    for (const id of affected) if (!owned.has(id)) all = true;
    const zones = new Set(sides.flatMap((s) => s.zones.filter((/** @type {any} */ z) => z.paths.some((/** @type {string} */ g) => matchGlob(p, g))).map((/** @type {any} */ z) => z.id)));
    const stores = new Set(sides.flatMap((s) => s.stores.filter((/** @type {any} */ st) => st.owner.file === p || st.schema.some((/** @type {string} */ g) => matchGlob(p, g)) || st.writers.some((/** @type {string} */ w) => zones.has(w))).map((/** @type {any} */ st) => st.id)));
    for (const j of journeys) {
      if (j.file === p || j.covers.some((g) => matchGlob(p, g)) || [...j.units, ...j.consumes].some((id) => affected.has(id)) || j.zones.some((id) => zones.has(id)) || j.stores.some((id) => stores.has(id))) picked.add(j.id);
    }
  }
  return { all, ids: all ? journeys.map((j) => j.id) : journeys.map((j) => j.id).filter((id) => picked.has(id)) };
}

const TOPS = ['app', 'lib', 'pkg', 'svc', 'web'];
const SUBS = ['src', 'test', 'core', 'ui'];

const richArb = fc.uniqueArray(fc.tuple(fc.constantFrom(...TOPS), fc.option(fc.constantFrom(...SUBS), { nil: undefined })).map(([t, s]) => (s ? `${t}/${s}` : t)), { minLength: 1, maxLength: 5 }).chain((unitPaths) => {
  const units = unitPaths.map((p, i) => ({ id: `unit-${i}`, path: p }));
  const ids = units.map((u) => u.id);
  const unitPath = fc.constantFrom(...unitPaths);
  const inside = fc.tuple(unitPath, fc.constantFrom(...SUBS, 'x.ts'), fc.constantFrom('a.ts', 'b.md', 'owner.db')).map(([u, a, b]) => `${u}/${a}/${b}`);
  const changed = fc.oneof({ weight: 8, arbitrary: inside }, { weight: 1, arbitrary: fc.constantFrom('out/x.ts', 'README.md') }, { weight: 1, arbitrary: unitPath.map((u) => `${u}/j0.md`) });
  const globArb = fc.tuple(unitPath, fc.constantFrom('**', 'src/**', '*/a.ts', 'x.ts/*')).map(([u, g]) => `${u}/${g}`);
  const sideArb = fc.constantFrom('base', 'cand', 'both', 'both');
  const subset = (/** @type {string[]} */ pool) => (pool.length ? fc.uniqueArray(fc.constantFrom(...pool), { maxLength: 2 }) : fc.constant(/** @type {string[]} */ ([])));
  return fc.record({
    unitSides: fc.array(sideArb, { minLength: units.length, maxLength: units.length }),
    zones: fc.array(fc.record({ paths: fc.array(globArb, { minLength: 1, maxLength: 2 }), side: sideArb }), { maxLength: 3 }),
    storeSeeds: fc.array(fc.record({ owner: unitPath.map((u) => `${u}/x.ts/owner.db`), schema: fc.array(globArb, { maxLength: 1 }), writerPicks: fc.array(fc.nat(2), { maxLength: 2 }), side: sideArb }), { maxLength: 2 }),
    journeySeeds: fc.array(fc.record({ covers: fc.array(globArb, { minLength: 1, maxLength: 3 }), units: subset(ids), consumes: subset(ids), zonePicks: fc.array(fc.nat(2), { maxLength: 2 }), storePicks: fc.array(fc.nat(1), { maxLength: 1 }), inUnit: fc.option(unitPath, { nil: undefined }) }), { minLength: 1, maxLength: 5 }),
    owners: fc.array(fc.oneof({ weight: 9, arbitrary: fc.constant(true) }, { weight: 1, arbitrary: fc.constant(false) }), { minLength: units.length, maxLength: units.length }),
    edges: fc.array(fc.tuple(fc.constantFrom(...ids), fc.constantFrom(...ids)), { maxLength: 4 }),
    paths: fc.uniqueArray(changed, { maxLength: 5 }),
  }).map((r) => {
    const zones = r.zones.map((z, i) => ({ id: `zone-${i}`, paths: z.paths, side: z.side }));
    const stores = r.storeSeeds.map((s, i) => ({ id: `store-${i}`, owner: { file: s.owner }, schema: s.schema, writers: [...new Set(s.writerPicks.filter((n) => n < zones.length).map((n) => `zone-${n}`))], side: s.side }));
    const journeys = r.journeySeeds.map((j, i) => ({
      id: `j${i}`,
      file: j.inUnit ? `${j.inUnit}/j${i}.md` : `journeys/j${i}.md`,
      status: /** @type {'active'} */ ('active'),
      hermetic: ['prove'],
      covers: [...new Set(j.covers)].sort(),
      units: [...j.units],
      consumes: [...j.consumes].sort(),
      zones: [...new Set(j.zonePicks.filter((n) => n < zones.length).map((n) => `zone-${n}`))].sort(),
      stores: [...new Set(j.storePicks.filter((n) => n < stores.length).map((n) => `store-${n}`))].sort(),
    }));
    units.forEach((u, i) => { if (r.owners[i]) /** @type {any} */ (journeys[i % journeys.length]).units.push(u.id); });
    for (const j of journeys) j.units = [...new Set(j.units)].sort();
    /** @param {string} side */
    const on = (side) => (/** @type {{ side: string }} */ x) => x.side === 'both' || x.side === side;
    const sideOf = (/** @type {string} */ side) => ({
      units: units.filter((_, i) => on(side)({ side: /** @type {string} */ (r.unitSides[i]) })),
      zones: zones.filter(on(side)),
      stores: stores.filter(on(side)),
    });
    /** @type {Map<string, Set<string>>} */
    const dependents = new Map();
    for (const [from, to] of r.edges) if (from !== to) dependents.set(from, new Set([...(dependents.get(from) ?? []), to]));
    return { sides: [sideOf('base'), sideOf('cand')], journeys, paths: r.paths, dependents };
  });
});

test('P16: the selection equals a plain selection over the union of both sides, and most cases are not "all"', () => {
  let narrow = 0;
  let runs = 0;
  fc.assert(fc.property(richArb, (m) => {
    runs++;
    const chosen = chooseJourneys({ sides: m.sides, journeys: m.journeys, paths: m.paths, dependents: m.dependents });
    const expected = reference(m.sides, m.journeys, m.paths, m.dependents);
    assert.equal(chosen.all, expected.all);
    assert.deepEqual(chosen.journeys.map((j) => j.id), expected.ids);
    if (!chosen.all && chosen.journeys.length) narrow++;
  }), { numRuns: 600 });
  assert.ok(narrow > runs / 5, `only ${narrow} of ${runs} cases selected some journeys without a doubt`);
});
