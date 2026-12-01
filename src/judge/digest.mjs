import { canonicalStringify, compareStrings } from '../base/canonical-json.mjs';
import { sha256Hex } from '../base/fingerprint.mjs';

/** @typedef {import('../base/canonical-json.mjs').JsonValue} JsonValue */
/** @typedef {[key: string, before: JsonValue, after: JsonValue]} PolicyChange */

export const DIGEST_PREFIX = 'square2-policy/2\n';

export const MAX_CHANGE_DEPTH = 256;

/** @typedef {{ obj: object, up: Chain }  | null} Chain */

/**
 * @param {Chain} chain
 * @param {object} obj
 * @returns {boolean}
 */
function holds(chain, obj) {
  for (let c = chain; c !== null; c = c.up) if (c.obj === obj) return true;
  return false;
}

/**
 * @param {any} v
 * @param {string | number} key
 * @returns {unknown} the value at the key, or null when reading it throws
 */
function read(v, key) {
  try {
    return v[key];
  } catch {
    return null;
  }
}

/**
 * The items of a list or the own enumerable entries of an object, read so that nothing throws: a
 * value whose type test or key list throws (a revoked proxy, a proxy with a throwing trap) gives null.
 * @param {object} v
 * @returns {{ list: unknown[] } | { entries: Array<[string, unknown]> } | null}
 */
function inspect(v) {
  try {
    if (Array.isArray(v)) {
      const n = v.length;
      /** @type {unknown[]} */
      const list = [];
      for (let i = 0; i < n; i++) list.push(read(v, i));
      return { list };
    }
    return { entries: Object.keys(v).map((key) => /** @type {[string, unknown]} */ ([key, read(v, key)])) };
  } catch {
    return null;
  }
}

/**
 * A JSON value for any input, with the rules of JSON.stringify: `undefined`, a function and a
 * symbol become null in a list and are left out of an object; a number that is not finite is
 * null; `-0` is 0. A BigInt is its decimal text, and a value that holds itself or nests deeper
 * than MAX_CHANGE_DEPTH levels is null there, and so is a value that cannot be read without an
 * error. Read without recursion.
 * @param {unknown} value
 * @returns {JsonValue}
 */
export function normalizeJson(value) {
  /** @type {{ out: JsonValue }} */
  const box = { out: null };
  /** @type {Array<{ v: unknown, set: (x: JsonValue) => void, chain: Chain, depth: number }>} */
  const stack = [{ v: value, set: (x) => { box.out = x; }, chain: null, depth: 0 }];
  while (stack.length > 0) {
    const { v, set, chain, depth } = /** @type {(typeof stack)[number]} */ (stack.pop());
    if (v === null || v === undefined || typeof v === 'function' || typeof v === 'symbol') set(null);
    else if (typeof v === 'boolean' || typeof v === 'string') set(v);
    else if (typeof v === 'number') set(Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : null);
    else if (typeof v === 'bigint') set(v.toString());
    else if (typeof v === 'object') {
      if (depth >= MAX_CHANGE_DEPTH || holds(chain, v)) {
        set(null);
        continue;
      }
      /** @type {Chain} */
      const inner = { obj: v, up: chain };
      const next = depth + 1;
      const parts = inspect(v);
      if (parts === null) set(null);
      else if ('list' in parts) {
        /** @type {JsonValue[]} */
        const arr = new Array(parts.list.length).fill(null);
        set(arr);
        parts.list.forEach((item, i) => stack.push({ v: item, set: (x) => { arr[i] = x; }, chain: inner, depth: next }));
      } else {
        /** @type {Record<string, JsonValue>} */
        const obj = {};
        set(obj);
        for (const [key, child] of parts.entries) {
          if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
          stack.push({ v: child, set: (x) => { Object.defineProperty(obj, key, { value: x, enumerable: true, writable: true, configurable: true }); }, chain: inner, depth: next });
        }
      }
    } else set(null);
  }
  return box.out;
}

/**
 * @param {unknown} key
 * @returns {string}
 */
function keyText(key) {
  if (typeof key === 'string') return key;
  if (typeof key === 'number' || typeof key === 'boolean' || typeof key === 'bigint') return String(key);
  return canonicalStringify(normalizeJson(key));
}

/**
 * The changes as `[key, before, after]` with JSON values, sorted by key and then by their
 * canonical text, so that the order of the input does not count. An entry that is no list is
 * read as a key without values.
 * @param {unknown} changes
 * @returns {PolicyChange[]}
 */
export function sortChanges(changes) {
  const outer = changes !== null && typeof changes === 'object' ? inspect(changes) : null;
  const list = outer !== null && 'list' in outer ? outer.list : [];
  return list
    .map((c) => {
      const parts = c !== null && typeof c === 'object' ? inspect(c) : null;
      const [key, before, after] = parts !== null && 'list' in parts ? parts.list : [c, null, null];
      /** @type {PolicyChange} */
      const change = [keyText(key), normalizeJson(before), normalizeJson(after)];
      return { change, text: canonicalStringify(change) };
    })
    .sort((a, b) => compareStrings(a.change[0], b.change[0]) || compareStrings(a.text, b.text))
    .map((x) => x.change);
}

/**
 * `sha256("square2-policy/2\n" + canonical JSON of the changes sorted by key)`.
 * @param {unknown} changes
 * @returns {string}
 */
export function policyDigest(changes) {
  return sha256Hex(DIGEST_PREFIX + canonicalStringify(sortChanges(changes)));
}
