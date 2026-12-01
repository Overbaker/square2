import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseJourneys } from '../../src/kernel/impact.mjs';

/**
 * @param {string} id
 * @param {Partial<import('../../src/kernel/impact.mjs').Declared>} [fields]
 * @returns {import('../../src/kernel/impact.mjs').Declared}
 */
function journey(id, fields = {}) {
  return { id, file: `journeys/${id}.md`, status: 'active', hermetic: ['prove'], covers: ['nowhere/**'], units: [], consumes: [], zones: [], stores: [], ...fields };
}

const candidate = {
  units: [{ id: 'unit-lib', path: 'lib' }],
  zones: [{ id: 'zone-write', paths: ['lib/w/**'] }],
  stores: [{ id: 'store-s', owner: { file: 'lib/owner.txt' }, schema: ['lib/schema/**'], writers: ['zone-write'] }],
};
const owner = journey('owner', { units: ['unit-lib'] });

/**
 * @param {readonly import('../../src/kernel/impact.mjs').Side[]} sides
 * @param {import('../../src/kernel/impact.mjs').Declared[]} journeys
 * @param {string} path
 */
function pick(sides, journeys, path) {
  const chosen = chooseJourneys({ sides, journeys, paths: [path] });
  assert.equal(chosen.all, false, chosen.reasons.join('\n'));
  return Object.fromEntries(chosen.journeys.map((j) => [j.id, j.reasons]));
}

test('a changed journey file selects its journey', () => {
  const docs = { units: [{ id: 'unit-docs', path: 'docs' }], zones: [], stores: [] };
  const own = journey('own', { file: 'docs/own.md' });
  const keeper = journey('keeper', { units: ['unit-docs'] });
  assert.deepEqual(pick([docs], [own, keeper], 'docs/own.md').own, ['docs/own.md is the journey file']);
  assert.equal(pick([docs], [own, keeper], 'docs/other.md').own, undefined);
});

test('the owner file, the schema and a writer zone of a store select the journeys of the store', () => {
  const user = journey('user', { stores: ['store-s'] });
  assert.deepEqual(pick([candidate], [owner, user], 'lib/owner.txt').user, ['lib/owner.txt touches store store-s']);
  assert.deepEqual(pick([candidate], [owner, user], 'lib/schema/a.sql').user, ['lib/schema/a.sql touches store store-s']);
  assert.deepEqual(pick([candidate], [owner, user], 'lib/w/x.ts').user, ['lib/w/x.ts touches store store-s']);
  assert.equal(pick([candidate], [owner, user], 'lib/other.ts').user, undefined);
});

test('a zone of a journey selects it', () => {
  const zoned = journey('zoned', { zones: ['zone-write'] });
  assert.deepEqual(pick([candidate], [owner, zoned], 'lib/w/x.ts').zoned, ['lib/w/x.ts lies in zone zone-write']);
  assert.equal(pick([candidate], [owner, zoned], 'lib/x.ts').zoned, undefined);
});

test('the units, zones and stores that only the base declares count', () => {
  const base = {
    units: [{ id: 'unit-old', path: 'legacy' }, ...candidate.units],
    zones: [{ id: 'zone-old', paths: ['lib/old/**'] }],
    stores: [{ id: 'store-old', owner: { file: 'lib/old.db' }, schema: [], writers: [] }],
  };
  const old = journey('old', { units: ['unit-old'] });
  const zoned = journey('zoned', { zones: ['zone-old'] });
  const stored = journey('stored', { stores: ['store-old'] });
  const journeys = [old, owner, stored, zoned];
  assert.deepEqual(Object.keys(pick([base, candidate], journeys, 'legacy/x.ts')), ['old']);
  assert.equal(chooseJourneys({ sides: [candidate], journeys, paths: ['legacy/x.ts'] }).all, true);
  assert.deepEqual(Object.keys(pick([base, candidate], journeys, 'lib/old/x.ts')), ['owner', 'zoned']);
  assert.deepEqual(Object.keys(pick([base, candidate], journeys, 'lib/old.db')), ['owner', 'stored']);
});
