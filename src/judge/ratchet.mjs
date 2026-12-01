import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { compareStrings } from '../base/canonical-json.mjs';
import { globProblem, isPattern, matchGlob } from '../base/glob.mjs';
import { STATE_RANK } from '../model/guardrails.mjs';
import { SCHEMA_URL } from '../model/load.mjs';

/** @typedef {import('./digest.mjs').PolicyChange} PolicyChange */
/** @typedef {Record<string, any>} SchemaNode */
/** @typedef {(key: string, before: unknown, after: unknown) => void} Report */

/**
 * What the ratchet compares of a model: the four model files as data and the evidence.
 * @typedef {object} RatchetModel
 * @property {Record<string, any>} policy
 * @property {ReadonlyArray<Record<string, any>>} guardrails
 * @property {Record<string, any> | null} architecture
 * @property {Record<string, any> | null} review
 * @property {{ baseline: { entries: ReadonlyArray<Record<string, any>> }, exceptions: ReadonlyArray<Record<string, any>> }} evidence
 */

/** The marks of `x-policy` that the ratchet knows. */
export const MARKS = Object.freeze(['description', 'coverage', 'permissions', 'minimum', 'maximum', 'ordered', 'fixed-records', 'fixed-map', 'by-kind', 'added-obligation', 'active', 'fresh-inputs']);

/** Keys that never count at the top level of a model file. */
const IGNORED_KEYS = new Set(['$schema', 'schema_version']);
/** The keys of the model files whose top level holds IGNORED_KEYS. */
const FILE_KEYS = new Set(['policy', 'architecture', 'review']);
/** The schema node of one glob. */
const GLOB_REF = '#/$defs/glob';

/** @type {SchemaNode | null} */
let loaded = null;

/** @returns {SchemaNode} the schema of the model files */
export function modelSchema() {
  loaded ??= /** @type {SchemaNode} */ (JSON.parse(readFileSync(SCHEMA_URL, 'utf8')));
  return loaded;
}

/**
 * @param {unknown} v
 * @returns {v is Record<string, any>}
 */
function isPlain(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * A schema node with its `$ref` resolved: the referenced node, then the node's own keys over it,
 * and the property maps of both merged (the node's own property wins). A node without its own
 * mark that is a union of objects (`anyOf`) gets the merged properties of its object branches.
 * @param {unknown} node
 * @param {SchemaNode} [schema]
 * @param {number} [depth]
 * @returns {SchemaNode}
 */
export function resolveSpec(node, schema = modelSchema(), depth = 0) {
  if (!isPlain(node) || depth > 32) return {};
  /** @type {SchemaNode} */
  let out = { ...node };
  if (typeof node.$ref === 'string') {
    const name = node.$ref.startsWith('#/$defs/') ? node.$ref.slice('#/$defs/'.length) : '';
    const target = resolveSpec(schema.$defs?.[name], schema, depth + 1);
    const { $ref, ...own } = node;
    out = { ...target, ...own };
    if (isPlain(target.properties) || isPlain(own.properties)) out.properties = { ...(target.properties ?? {}), ...(own.properties ?? {}) };
  }
  if (Array.isArray(out.anyOf) && out['x-policy'] === undefined && out.properties === undefined) {
    const branches = out.anyOf.map((/** @type {unknown} */ b) => resolveSpec(b, schema, depth + 1)).filter((b) => isPlain(b.properties));
    if (branches.length > 0) {
      /** @type {Record<string, unknown>} */
      const properties = {};
      for (const b of branches) for (const [k, v] of Object.entries(b.properties)) if (!(k in properties)) properties[k] = v;
      out = { ...out, type: 'object', properties };
    }
  }
  return out;
}

/**
 * @param {unknown} covering a glob or a value
 * @param {unknown} covered a glob or a value
 * @returns {boolean} whether `covering` surely covers every path that `covered` names
 */
function covers(covering, covered) {
  if (isDeepStrictEqual(covering, covered)) return true;
  if (typeof covering !== 'string' || typeof covered !== 'string') return false;
  const c = covering;
  const p = covered;
  if (c === '**' || c === '**/*') return true;
  if (c.endsWith('/**') && !isPattern(c.slice(0, -3)) && p.startsWith(c.slice(0, -2))) return true;
  return !isPattern(p) && !/[{[]/.test(c) && globProblem(c) === null && matchGlob(p, c);
}

/**
 * Whether some glob of `previous` is no longer covered by a glob of `current`. A glob covers a
 * path when it is equal, `**`, a literal directory followed by `/**`, or a glob without braces and
 * classes that matches the literal path; anything less sure counts as lost.
 * @param {readonly unknown[]} previous
 * @param {readonly unknown[]} current
 * @returns {boolean}
 */
export function lostCoverage(previous, current) {
  return previous.some((p) => !current.some((c) => covers(c, p)));
}

/**
 * Whether some entry of `previous` is not an entry of `current`, compared as values.
 * @param {readonly unknown[]} previous
 * @param {readonly unknown[]} current
 * @returns {boolean}
 */
export function lostMembers(previous, current) {
  return previous.some((p) => !current.some((c) => isDeepStrictEqual(c, p)));
}

/**
 * @param {SchemaNode} spec a resolved list node
 * @returns {boolean} whether the schema says that the items of the list are globs
 */
function holdsGlobs(spec) {
  return isPlain(spec.items) && spec.items.$ref === GLOB_REF;
}

/**
 * Whether `current` does not keep every entry of `previous` in its order.
 * @param {readonly unknown[]} previous
 * @param {readonly unknown[]} current
 * @returns {boolean}
 */
export function lostSequence(previous, current) {
  let kept = 0;
  for (const item of current) if (kept < previous.length && isDeepStrictEqual(item, previous[kept])) kept++;
  return kept < previous.length;
}

/**
 * @param {unknown} v
 * @returns {unknown[]}
 */
function listOf(v) {
  return v === undefined || v === null ? [] : Array.isArray(v) ? v : [v];
}

/**
 * @param {SchemaNode} spec
 * @returns {SchemaNode | null} the resolved item schema when the list is one of records with an id
 */
function recordItems(spec) {
  if (!isPlain(spec.items)) return null;
  const items = resolveSpec(spec.items);
  return isPlain(items.properties) && isPlain(items.properties.id) ? items : null;
}

/**
 * Compare two values at one place of the schema and report every change that needs an approval,
 * as the `x-policy` mark of the place says. A place without a mark changes only with an approval.
 * @param {unknown} node the schema node of the place
 * @param {unknown} before
 * @param {unknown} after
 * @param {string} key
 * @param {Report} report
 */
export function fieldChanges(node, before, after, key, report) {
  if (isDeepStrictEqual(before, after)) return;
  if (!isPlain(node)) {
    report(key, before, after);
    return;
  }
  const spec = resolveSpec(node);
  const mode = spec['x-policy'];
  if (mode === 'description') return;
  if (mode === 'coverage' || mode === 'permissions') {
    if (before !== undefined && before !== null && !Array.isArray(before)) return report(key, before, after);
    if (after !== undefined && after !== null && !Array.isArray(after)) return report(key, before, after);
    const [wider, narrower] = mode === 'coverage' ? [listOf(before), listOf(after)] : [listOf(after), listOf(before)];
    if (holdsGlobs(spec) ? lostCoverage(wider, narrower) : lostMembers(wider, narrower)) report(key, before, after);
    return;
  }
  if (mode === 'minimum') {
    if (Number(after ?? 0) < Number(before ?? 0) || Number.isNaN(Number(after ?? 0))) report(key, before, after);
    return;
  }
  if (mode === 'maximum') {
    if (Number(after ?? Infinity) > Number(before ?? Infinity) || Number.isNaN(Number(after ?? Infinity))) report(key, before, after);
    return;
  }
  if (mode === 'active') {
    if (after !== 'active') report(key, before, after);
    return;
  }
  if (mode === 'fresh-inputs') {
    if ((after ?? 'out') !== 'out') report(key, before, after);
    return;
  }
  if (mode === 'ordered') {
    const a = listOf(before);
    const b = listOf(after);
    if (lostSequence(a, b) || b.length !== a.length) report(key, before, after);
    return;
  }
  if (mode === 'fixed-map') return report(key, before, after);
  if (mode === 'added-obligation') {
    if (before !== undefined) report(key, before, after);
    return;
  }
  const items = mode === 'by-kind' || mode === 'fixed-records' ? (isPlain(spec.items) ? resolveSpec(spec.items) : {}) : recordItems(spec);
  const listOrAbsent = (/** @type {unknown} */ v) => v === undefined || v === null || Array.isArray(v);
  if (items !== null && listOrAbsent(before) && listOrAbsent(after)) {
    const id = mode === 'by-kind' ? 'kind' : 'id';
    recordChanges(spec.items, listOf(before), listOf(after), id, key, mode === 'fixed-records', report);
    return;
  }
  if (spec.type === 'object' && (before === undefined || isPlain(before)) && isPlain(after)) {
    const old = before ?? {};
    for (const k of [...new Set([...Object.keys(old), ...Object.keys(after)])].sort(compareStrings)) {
      if (IGNORED_KEYS.has(k) && FILE_KEYS.has(key)) continue;
      const child = isPlain(spec.properties) && Object.hasOwn(spec.properties, k) ? spec.properties[k] : spec.additionalProperties;
      fieldChanges(child, old[k], after[k], `${key}.${k}`, report);
    }
    return;
  }
  report(key, before, after);
}

/**
 * Lists of records compared by a key field: a removed record is a change, an added one is free
 * unless `fixed`; records of both sides are compared field by field.
 * @param {unknown} itemNode
 * @param {readonly unknown[]} before
 * @param {readonly unknown[]} after
 * @param {string} idKey
 * @param {string} key
 * @param {boolean} fixed
 * @param {Report} report
 */
function recordChanges(itemNode, before, after, idKey, key, fixed, report) {
  /** @param {unknown} r */
  const idOf = (r) => (isPlain(r) ? String(r[idKey]) : JSON.stringify(r) ?? 'null');
  const current = new Map(after.map((r) => [idOf(r), r]));
  for (const record of before) {
    const id = idOf(record);
    if (current.has(id)) fieldChanges(itemNode, record, current.get(id), `${key}.${id}`, report);
    else report(`${key}.${id}`, record, undefined);
    current.delete(id);
  }
  if (fixed) for (const [id, record] of current) report(`${key}.${id}`, undefined, record);
}

/**
 * @param {unknown} proof
 * @returns {boolean}
 */
function hasProof(proof) {
  return proof !== undefined && proof !== null;
}

/**
 * The guardrails, by id: a removed guardrail is a change and an added one is free. Of a guardrail
 * on both sides, `state` may only rise by STATE_RANK, a first proof is free while a changed or
 * removed one is a change, and every other field follows the schema.
 * @param {ReadonlyArray<Record<string, any>>} before
 * @param {ReadonlyArray<Record<string, any>>} after
 * @param {Report} report
 */
function guardrailChanges(before, after, report) {
  const item = { $ref: '#/$defs/guardrail' };
  const spec = resolveSpec(item);
  const current = new Map(after.map((g) => [String(g.id), g]));
  for (const g of before) {
    const key = `guardrails.${g.id}`;
    const next = current.get(String(g.id));
    if (next === undefined) {
      report(key, g, undefined);
      continue;
    }
    for (const k of [...new Set([...Object.keys(g), ...Object.keys(next)])].sort(compareStrings)) {
      const a = g[k];
      const b = next[k];
      if (isDeepStrictEqual(a, b)) continue;
      if (k === 'state') {
        const rankA = Object.hasOwn(STATE_RANK, a) ? STATE_RANK[/** @type {keyof typeof STATE_RANK} */ (a)] : -1;
        const rankB = Object.hasOwn(STATE_RANK, b) ? STATE_RANK[/** @type {keyof typeof STATE_RANK} */ (b)] : -1;
        if (rankB < rankA || rankB < 0) report(`${key}.state`, a, b);
      } else if (k === 'proof') {
        if (hasProof(a)) report(`${key}.proof`, a, b);
      } else {
        fieldChanges(spec.properties?.[k], a, b, `${key}.${k}`, report);
      }
    }
  }
}

/**
 * Evidence may only shrink: a new baseline fingerprint or a higher count, a new exception, a wider
 * scope, another guardrail or fingerprint, or a later expiry of an exception is a change.
 * Removals are free, and approvals are never compared.
 * @param {RatchetModel['evidence']} before
 * @param {RatchetModel['evidence']} after
 * @param {Report} report
 */
function evidenceChanges(before, after, report) {
  const baseline = new Map(before.baseline.entries.map((e) => [String(e.fingerprint), e]));
  for (const e of after.baseline.entries) {
    const old = baseline.get(String(e.fingerprint));
    if (old === undefined || !(Number(e.count) <= Number(old.count))) report(`baseline.${e.fingerprint}`, old, e);
  }
  const exceptions = new Map(before.exceptions.map((x) => [String(x.id), x]));
  for (const x of after.exceptions) {
    const old = exceptions.get(String(x.id));
    const wider = old !== undefined && (
      old.guardrail !== x.guardrail
      || lostCoverage([x.scope], [old.scope])
      || (old.fingerprint !== undefined && old.fingerprint !== x.fingerprint)
      || !(String(x.expires_at) <= String(old.expires_at)));
    if (old === undefined || wider) report(`exceptions.${x.id}`, old, x);
  }
}

/**
 * @param {RatchetModel | null} model
 * @returns {RatchetModel} an absent model as a model that holds nothing
 */
function orEmpty(model) {
  return model ?? { policy: /** @type {any} */ (undefined), guardrails: [], architecture: null, review: null, evidence: { baseline: { entries: [] }, exceptions: [] } };
}

/**
 * Every change between the model of the base and the model of the candidate that needs an
 * approval, as `[key, before, after]` with null for a missing side, sorted by key. A missing
 * model (null) holds nothing, so a candidate without a model loses every field of the base.
 * @param {RatchetModel | null} base
 * @param {RatchetModel | null} candidate
 * @returns {PolicyChange[]}
 */
export function modelChanges(base, candidate) {
  const a = orEmpty(base);
  const b = orEmpty(candidate);
  /** @type {Array<{ change: PolicyChange, text: string }>} */
  const out = [];
  /** @type {Report} */
  const report = (key, before, after) => {
    /** @type {PolicyChange} */
    const change = [key, /** @type {any} */ (before ?? null), /** @type {any} */ (after ?? null)];
    out.push({ change, text: JSON.stringify(change) });
  };
  const defs = modelSchema().$defs ?? {};
  fieldChanges(defs.policy, a.policy ?? undefined, b.policy ?? undefined, 'policy', report);
  guardrailChanges(a.guardrails, b.guardrails, report);
  fieldChanges(defs.architecture, a.architecture ?? undefined, b.architecture ?? undefined, 'architecture', report);
  fieldChanges(defs.review, a.review ?? undefined, b.review ?? undefined, 'review', report);
  evidenceChanges(a.evidence, b.evidence, report);
  return out.sort((x, y) => compareStrings(x.change[0], y.change[0]) || compareStrings(x.text, y.text)).map((x) => x.change);
}
