import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { BUILTIN_CHECKS as EVERY_BUILTIN, CHECKS as EVERY_CHECK, ENGINE_CHECKS as CHECKS, checkNameOf } from '../../src/checks/index.mjs';
import { BUILTIN_IDS, ENGINES } from '../../src/model/guardrails.mjs';

/** Every check name that the frozen map CHECKS holds. */
const CHECK_NAMES = ['command', 'depcruise', 'eslint', 'generated', 'ledger', 'oxlint', 'pattern', 'registries', 'reserved', 'ruff', 'suppressions', 'sync', 'units'];

/** Every pair of a built-in id and the check that BUILTIN_CHECKS gives it. */
const BUILTIN_PAIRS = [
  ['ARCH-EXPORTS', 'units'],
  ['ARCH-GENERATED', 'generated'],
  ['ARCH-LEDGER', 'ledger'],
  ['ARCH-REGISTRY', 'registries'],
  ['ARCH-RESERVED', 'reserved'],
  ['ARCH-SYNC', 'sync'],
  ['ARCH-TSCONFIG', 'units'],
  ['ARCH-UNIT', 'units'],
];

/**
 * @template T
 * @param {Readonly<Record<string, T>>} map
 * @param {readonly string[]} keys
 * @returns {Readonly<Record<string, T>>} the frozen part of the map with these keys
 */
function part(map, keys) {
  return Object.freeze(Object.fromEntries(keys.filter((k) => Object.hasOwn(map, k)).map((k) => [k, /** @type {T} */ (map[k])])));
}

const ALL_CHECKS = part(EVERY_CHECK, [...ENGINES, 'generated', 'units']);
const BUILTIN_CHECKS = part(EVERY_BUILTIN, ['ARCH-EXPORTS', 'ARCH-GENERATED', 'ARCH-TSCONFIG', 'ARCH-UNIT']);

test('CHECKS is frozen and holds exactly the seven engines', () => {
  assert.equal(Object.isFrozen(CHECKS), true);
  assert.deepEqual(Object.keys(CHECKS).sort(), ['command', 'depcruise', 'eslint', 'oxlint', 'pattern', 'ruff', 'suppressions']);
  assert.deepEqual(Object.keys(CHECKS).sort(), [...ENGINES].sort());
  for (const [name, check] of Object.entries(CHECKS)) {
    assert.equal(check.name, name);
    assert.equal(check.fixtures, true, name);
    assert.equal(typeof check.check, 'function', name);
  }
  assert.equal(typeof CHECKS.eslint.checkMany, 'function');
  assert.equal(typeof CHECKS.oxlint.checkMany, 'function');
  assert.equal(typeof CHECKS.ruff.checkMany, 'function');
});

test('CHECKS cannot be extended or changed', () => {
  assert.throws(() => { /** @type {any} */ (CHECKS).mine = CHECKS.pattern; }, TypeError);
  assert.throws(() => { /** @type {any} */ (CHECKS).pattern = CHECKS.command; }, TypeError);
  assert.throws(() => { delete (/** @type {any} */ (CHECKS)).ruff; }, TypeError);
  assert.equal(Object.keys(CHECKS).length, 7);
});

test('the frozen map holds the seven engines and the built-in checks, and names each built-in id', () => {
  assert.equal(Object.isFrozen(ALL_CHECKS), true);
  assert.deepEqual(Object.keys(ALL_CHECKS).sort(), [...ENGINES, 'generated', 'units'].sort());
  for (const name of ENGINES) assert.equal(ALL_CHECKS[name], CHECKS[name]);
  for (const name of ['generated', 'units']) {
    assert.equal(ALL_CHECKS[name]?.name, name);
    assert.equal(ALL_CHECKS[name]?.fixtures, false);
    assert.equal(typeof ALL_CHECKS[name]?.check, 'function');
  }
  assert.equal(Object.isFrozen(BUILTIN_CHECKS), true);
  assert.deepEqual({ ...BUILTIN_CHECKS }, { 'ARCH-EXPORTS': 'units', 'ARCH-GENERATED': 'generated', 'ARCH-TSCONFIG': 'units', 'ARCH-UNIT': 'units' });
  for (const [id, name] of Object.entries(BUILTIN_CHECKS)) {
    assert.ok(BUILTIN_IDS.includes(id), id);
    assert.ok(Object.hasOwn(ALL_CHECKS, name), name);
  }
  assert.throws(() => { /** @type {any} */ (BUILTIN_CHECKS)['ARCH-POLICY'] = 'units'; }, TypeError);
  assert.throws(() => { /** @type {any} */ (ALL_CHECKS).mine = CHECKS.pattern; }, TypeError);
});

test('checkNameOf gives the engine, the built-in check, or null', () => {
  assert.equal(checkNameOf({ id: 'S2-X-ONE', kind: 'engine', check: { engine: 'ruff' } }), 'ruff');
  assert.equal(checkNameOf({ id: 'ARCH-UNIT', kind: 'builtin' }), 'units');
  assert.equal(checkNameOf({ id: 'ARCH-TSCONFIG', kind: 'builtin' }), 'units');
  assert.equal(checkNameOf({ id: 'ARCH-EXPORTS', kind: 'builtin' }), 'units');
  assert.equal(checkNameOf({ id: 'ARCH-GENERATED', kind: 'builtin' }), 'generated');
  assert.equal(checkNameOf({ id: 'ARCH-POLICY', kind: 'builtin' }), null);
  assert.equal(checkNameOf({ id: 'ARCH-constructor', kind: 'builtin' }), null);
  assert.equal(checkNameOf({ id: 'S2-TESTS-RUN', kind: 'external', check: { external: 'test', command: 'npm test' } }), null);
});

test('the frozen maps hold exactly the listed checks and built-in ids', () => {
  assert.equal(Object.isFrozen(EVERY_CHECK), true);
  assert.equal(Object.isFrozen(EVERY_BUILTIN), true);
  assert.deepEqual(Object.keys(EVERY_CHECK).sort(), [...CHECK_NAMES].sort());
  assert.deepEqual(Object.entries(EVERY_BUILTIN).sort(), [...BUILTIN_PAIRS].sort());
  for (const [name, check] of Object.entries(EVERY_CHECK)) assert.equal(check.name, name);
  for (const [, name] of BUILTIN_PAIRS) assert.ok(CHECK_NAMES.includes(name), name);
  assert.ok(!Object.hasOwn(EVERY_BUILTIN, 'ARCH-POLICY'));
});

test('every check object of the maps is frozen', () => {
  for (const [name, check] of Object.entries(EVERY_CHECK)) {
    assert.equal(Object.isFrozen(check), true, name);
    assert.throws(() => { /** @type {any} */ (check).check = async () => ({ findings: [], version: 'x', unknown: [] }); }, TypeError, name);
  }
});

test('checkNameOf: an engine name only when the engine map holds it; null for external, ARCH-POLICY and an id that is no built-in id of the tool', () => {
  /** @param {string} id @returns {(e: unknown) => boolean} */
  const modelError = (id) => (e) => e instanceof ToolError && e.code === 'S2-MODEL' && e.message.includes(id) && e.instead !== '';
  for (const engine of ENGINES) assert.equal(checkNameOf({ id: 'S2-X-ONE', kind: 'engine', check: { engine } }), engine);
  for (const engine of ['units', 'generated', 'constructor', 'toString', '__proto__', 'nope', '']) {
    assert.throws(() => checkNameOf({ id: 'S2-X-ENGINE', kind: 'engine', check: { engine } }), modelError('S2-X-ENGINE'), engine);
  }
  assert.throws(() => checkNameOf({ id: 'S2-X-NONE', kind: 'engine' }), modelError('S2-X-NONE'));
  for (const id of ['ARCH-constructor', 'ARCH-toString', 'ARCH-NOT-A-CHECK']) {
    assert.equal(checkNameOf({ id, kind: 'builtin' }), null, id);
  }
  for (const id of BUILTIN_IDS) {
    if (id === 'ARCH-POLICY') assert.equal(checkNameOf({ id, kind: 'builtin' }), null);
    else if (Object.hasOwn(EVERY_BUILTIN, id)) assert.equal(checkNameOf({ id, kind: 'builtin' }), EVERY_BUILTIN[id]);
    else assert.throws(() => checkNameOf({ id, kind: 'builtin' }), modelError(id), `${id} has no check yet`);
  }
  assert.equal(checkNameOf({ id: 'S2-TESTS-RUN', kind: 'external', check: { external: 'test' } }), null);
  assert.throws(() => checkNameOf({ id: 'S2-X-KIND', kind: /** @type {any} */ ('other') }), modelError('S2-X-KIND'));
});

test('checkNameOf: a built-in id of the tool that the map of built-in checks lacks is S2-MODEL', () => {
  for (const [id, name] of BUILTIN_PAIRS) {
    const lacking = Object.freeze(Object.fromEntries(Object.entries(EVERY_BUILTIN).filter(([k]) => k !== id)));
    assert.throws(() => checkNameOf({ id, kind: 'builtin' }, lacking), (e) => e instanceof ToolError && e.code === 'S2-MODEL' && e.message.includes(id) && e.instead !== '', id);
    assert.equal(checkNameOf({ id, kind: 'builtin' }, EVERY_BUILTIN), name);
    assert.equal(checkNameOf({ id: 'ARCH-POLICY', kind: 'builtin' }, lacking), null);
    assert.equal(checkNameOf({ id: 'ARCH-NOT-A-CHECK', kind: 'builtin' }, lacking), null);
  }
});
