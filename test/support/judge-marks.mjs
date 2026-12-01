import { readFileSync } from 'node:fs';

/** @typedef {Record<string, any>} Node */
/** @typedef {Array<string | number>} Path */
/** @typedef {{ path: Path, mark: string, pointer: string }} Site */

export const SCHEMA = /** @type {Node} */ (JSON.parse(readFileSync(new URL('../../schemas/model.v2.json', import.meta.url), 'utf8')));

/** The value at a place that the edit removes or that is not there. */
export const ABSENT = Symbol('absent');

/**
 * @param {string} pointer a pointer into the schema, written `#/...`
 * @returns {Node | undefined}
 */
function at(pointer) {
  /** @type {any} */
  let node = SCHEMA;
  for (const raw of pointer.replace(/^#\/?/, '').split('/').filter((t) => t !== '')) {
    node = node?.[raw.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return node;
}

/**
 * @param {string} key
 * @returns {string}
 */
function token(key) {
  return key.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * The pointers whose keys make up a schema node: the node, then what its `$ref` names, then, for
 * a union without its own mark, every branch.
 * @param {string} pointer
 * @param {number} [depth]
 * @returns {string[]}
 */
function views(pointer, depth = 0) {
  const node = at(pointer);
  if (node === undefined || node === null || typeof node !== 'object' || depth > 32) return [];
  const out = [pointer];
  if (typeof node.$ref === 'string') out.push(...views(node.$ref, depth + 1));
  if (Array.isArray(node.anyOf) && node['x-policy'] === undefined) node.anyOf.forEach((/** @type {unknown} */ _, /** @type {number} */ i) => out.push(...views(`${pointer}/anyOf/${i}`, depth + 1)));
  return out;
}

/**
 * Every pointer of the schema file at which an `x-policy` mark is written.
 * @returns {Map<string, string>} pointer to mark
 */
export function markPointers() {
  /** @type {Map<string, string>} */
  const out = new Map();
  /** @param {unknown} node @param {string} pointer */
  const walk = (node, pointer) => {
    if (node === null || typeof node !== 'object') return;
    const record = /** @type {Record<string, unknown>} */ (node);
    if (typeof record['x-policy'] === 'string') out.set(pointer, record['x-policy']);
    for (const [k, v] of Object.entries(record)) walk(v, `${pointer}/${token(k)}`);
  };
  walk(SCHEMA, '#');
  return out;
}

/** The places of the model that the ratchet compares, with the schema node of each. */
export const MODEL_PARTS = Object.freeze({ policy: '#/$defs/policy', guardrails: '#/$defs/guardrails/properties/guardrails', architecture: '#/$defs/architecture', review: '#/$defs/review' });

/** Fields of a guardrail that fixed rules judge instead of the marks. */
const FIXED_FIELDS = new Set(['state', 'proof']);

/**
 * Every place of a model value that a marked schema node describes, found by walking the value
 * with the schema: the path in the value, the mark, and the pointer where the mark is written.
 * The fields `state` and `proof` of a guardrail are left out: fixed rules judge them.
 * @param {Record<string, unknown>} model a model as the ratchet reads it ({ policy, guardrails, architecture, review })
 * @returns {Site[]}
 */
export function markedSites(model) {
  /** @type {Site[]} */
  const out = [];
  /** @param {string} pointer @param {unknown} value @param {Path} path */
  const walk = (pointer, value, path) => {
    const all = views(pointer);
    const marked = all.find((p) => typeof at(p)?.['x-policy'] === 'string');
    if (marked !== undefined) out.push({ path, mark: /** @type {string} */ (at(marked)?.['x-policy']), pointer: marked });
    if (Array.isArray(value)) {
      const holder = all.find((p) => at(p)?.items !== undefined);
      if (holder !== undefined) value.forEach((v, i) => walk(`${holder}/items`, v, [...path, i]));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const inGuardrail = path.length === 2 && path[0] === 'guardrails';
    for (const [k, v] of Object.entries(value)) {
      if (inGuardrail && FIXED_FIELDS.has(k)) continue;
      const own = all.find((p) => at(p)?.properties?.[k] !== undefined);
      const extra = all.find((p) => at(p)?.additionalProperties !== undefined && typeof at(p)?.additionalProperties === 'object');
      const child = own !== undefined ? `${own}/properties/${token(k)}` : extra !== undefined ? `${extra}/additionalProperties` : null;
      if (child !== null) walk(child, v, [...path, k]);
    }
  };
  for (const [part, pointer] of Object.entries(MODEL_PARTS)) {
    if (model[part] !== null && model[part] !== undefined) walk(pointer, model[part], [part]);
  }
  return out;
}

/**
 * @param {unknown} root
 * @param {Path} path
 * @returns {unknown} the value at the path, or ABSENT
 */
export function getAt(root, path) {
  /** @type {any} */
  let v = root;
  for (const k of path) {
    if (v === null || typeof v !== 'object' || !Object.hasOwn(v, k)) return ABSENT;
    v = v[k];
  }
  return v;
}

/**
 * @template T
 * @param {T} root
 * @param {Path} path
 * @param {unknown} value ABSENT removes the key
 * @returns {T} a copy of the root with the value at the path
 */
export function setAt(root, path, value) {
  const copy = structuredClone(root);
  /** @type {any} */
  let v = copy;
  for (const k of path.slice(0, -1)) v = v[k];
  const last = /** @type {string | number} */ (path.at(-1));
  if (value === ABSENT) {
    if (Array.isArray(v)) v.splice(Number(last), 1);
    else delete v[last];
  } else v[last] = structuredClone(value);
  return copy;
}

/**
 * @param {unknown} v
 * @returns {unknown} another value of the same kind
 */
export function reworded(v) {
  if (typeof v === 'string') return `${v} (reworded)`;
  if (typeof v === 'number') return v + 1;
  if (typeof v === 'boolean') return !v;
  if (Array.isArray(v)) return v.length > 0 ? [...v, v[0]] : ['reworded'];
  if (v !== null && typeof v === 'object') return { ...v, reworded: true };
  return 'reworded';
}

/**
 * @param {unknown} v
 * @returns {unknown[]}
 */
function list(v) {
  return Array.isArray(v) && v.length > 0 ? v : ['zz-seed/**'];
}

/**
 * @param {unknown[]} v
 * @returns {string} an entry that no entry of the list covers
 */
function extra(v) {
  return `zz-extra-${String(v[0] ?? 'entry')}`;
}

/**
 * @param {unknown} v
 * @returns {unknown} another value for an obligation that exists
 */
function otherObligation(v) {
  if (typeof v === 'number') return v + 1;
  if (typeof v === 'string' && /^[0-9a-f]{7,64}$/.test(v)) return `${v.slice(0, -1)}${v.endsWith('0') ? '1' : '0'}`;
  return `${String(v)}x`;
}

/**
 * @typedef {object} Edit
 * @property {(v: unknown) => unknown} seed the value the edit starts from, made from the value at the place
 * @property {(v: unknown) => unknown} edit the edited value
 */

/**
 * For each mark: an edit in the weaker direction (a change) and an edit in the stronger direction
 * (no change). null where the mark has no such direction: a description has no weaker one, and an
 * ordered list, a fixed map and fixed records have no stronger one.
 * @type {Record<string, { weaken: Edit | null, tighten: Edit | null }>}
 */
export const EDITS = {
  description: { weaken: null, tighten: { seed: (v) => v, edit: reworded } },
  coverage: {
    weaken: { seed: list, edit: () => [] },
    tighten: { seed: list, edit: (v) => [...list(v), extra(list(v))] },
  },
  permissions: {
    weaken: { seed: list, edit: (v) => [...list(v), extra(list(v))] },
    tighten: { seed: list, edit: (v) => list(v).slice(1) },
  },
  minimum: {
    weaken: { seed: (v) => (typeof v === 'boolean' ? true : typeof v === 'number' ? Math.max(2, v) : 2), edit: (v) => (typeof v === 'boolean' ? false : Number(v) - 1) },
    tighten: { seed: (v) => (typeof v === 'boolean' ? false : typeof v === 'number' ? v : 2), edit: (v) => (typeof v === 'boolean' ? true : Number(v) + 1) },
  },
  maximum: {
    weaken: { seed: (v) => (typeof v === 'number' ? v : 30), edit: (v) => Number(v) + 1 },
    tighten: { seed: (v) => (typeof v === 'number' ? Math.max(2, v) : 30), edit: (v) => Number(v) - 1 },
  },
  active: {
    weaken: { seed: () => 'active', edit: () => 'planned' },
    tighten: { seed: () => 'planned', edit: () => 'active' },
  },
  'fresh-inputs': {
    weaken: { seed: () => 'out', edit: () => 'checkout' },
    tighten: { seed: () => 'checkout', edit: () => 'out' },
  },
  'added-obligation': {
    weaken: { seed: (v) => v, edit: otherObligation },
    tighten: { seed: () => ABSENT, edit: () => ABSENT },
  },
  'fixed-records': {
    weaken: { seed: (v) => v, edit: (v) => { const r = /** @type {any[]} */ (v); return [...r, { ...r[0], id: `${r[0].id}-extra` }]; } },
    tighten: null,
  },
  'fixed-map': {
    weaken: { seed: (v) => v, edit: (v) => ({ .../** @type {object} */ (v), './zz-extra': Object.values(/** @type {object} */ (v))[0] ?? 'zz-extra' }) },
    tighten: null,
  },
  'by-kind': {
    weaken: { seed: (v) => v, edit: (v) => /** @type {any[]} */ (v).slice(1) },
    tighten: { seed: (v) => v, edit: (v) => { const r = /** @type {any[]} */ (v); return [...r, { ...r[0], kind: `${r[0].kind}-extra` }]; } },
  },
  ordered: {
    weaken: { seed: (v) => v, edit: (v) => [.../** @type {unknown[]} */ (v), 'zz-extra'] },
    tighten: null,
  },
};

/**
 * The pair of values (before, after) of an edit at a place whose value is `v`. For an added
 * obligation in the stronger direction the place is empty before and holds `v` after.
 * @param {string} mark
 * @param {'weaken' | 'tighten'} direction
 * @param {unknown} v
 * @returns {[unknown, unknown] | null}
 */
export function editPair(mark, direction, v) {
  const e = EDITS[mark]?.[direction];
  if (!e) return null;
  if (mark === 'added-obligation' && direction === 'tighten') return [ABSENT, v];
  const start = e.seed(v);
  return [start, e.edit(start)];
}

/**
 * The same model written another way: the keys of every object in reverse order and every list
 * of records in reverse order. Lists of plain values keep their order.
 * @param {unknown} v
 * @returns {unknown}
 */
export function reformatted(v) {
  if (Array.isArray(v)) {
    const items = v.map(reformatted);
    return items.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x)) ? items.reverse() : items;
  }
  if (v === null || typeof v !== 'object') return v;
  return Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, k === 'options' || k === 'extension' ? x : reformatted(x)]));
}
