import { readFileSync } from 'node:fs';
import { compareStrings } from '../base/canonical-json.mjs';
import { daysBetween, isIsoDate } from '../base/clock.mjs';
import { valueText } from '../base/diagnostics.mjs';
import { PathError, findingPath, fingerprint, hasControlChar, normalizeSubject, toPosixPath } from '../base/fingerprint.mjs';
import { globHasLiteral, globProblem } from '../base/glob.mjs';
import { validate } from '../base/schema.mjs';

/** @typedef {import('../base/schema.mjs').SchemaObject} SchemaObject */

/**
 * @typedef {object} BaselineEntry
 * @property {string} fingerprint
 * @property {string} guardrail
 * @property {string} path
 * @property {string} subject
 * @property {number} count
 */
/** @typedef {{ schema_version: 2, entries: BaselineEntry[] }} Baseline */

/**
 * @typedef {object} Exception
 * @property {string} id
 * @property {string} guardrail
 * @property {string} scope
 * @property {string} [fingerprint]
 * @property {string} reason
 * @property {string} owner
 * @property {string} adr
 * @property {string} created_at
 * @property {string} expires_at
 * @property {string} [renews]
 */

/**
 * @typedef {object} Approval
 * @property {string} id
 * @property {string} approver
 * @property {string} date
 * @property {string} reason
 * @property {string} adr
 * @property {string} [policy_digest]
 */

export const MAX_DEPTH = 64;

/**
 * How deep the arrays and objects of a JSON text nest, read without recursion.
 * @param {string} text
 * @returns {number}
 */
export function textDepth(text) {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i++;
      else if (c === 34) inString = false;
    } else if (c === 34) inString = true;
    else if (c === 91 || c === 123) {
      depth++;
      if (depth > max) max = depth;
    } else if (c === 93 || c === 125) depth--;
  }
  return max;
}

/**
 * How deep the arrays and objects of a value nest, measured without recursion. It stops as soon as
 * the depth passes `limit`, so a value that holds itself ends too.
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {number} the depth, or a number above `limit` once it is passed
 */
export function valueDepth(value, limit = MAX_DEPTH) {
  let max = 0;
  /** @type {WeakMap<object, number>} */
  const seen = new WeakMap();
  /** @type {Array<[unknown, number]>} */
  const stack = [[value, 0]];
  while (stack.length > 0) {
    const [v, d] = /** @type {[unknown, number]} */ (stack.pop());
    if (v === null || typeof v !== 'object') continue;
    if ((seen.get(v) ?? -1) >= d) continue;
    seen.set(v, d);
    if (d + 1 > max) max = d + 1;
    if (max > limit) return max;
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push([child, d + 1]);
  }
  return max;
}

/**
 * Parse a JSON text that nests at most MAX_DEPTH levels and holds only finite numbers.
 * @param {string} text
 * @returns {{ doc: any, error: null } | { doc: undefined, error: { reason: 'depth' | 'syntax' | 'finite', message: string } }}
 */
export function parseJson(text) {
  if (textDepth(text) > MAX_DEPTH) return { doc: undefined, error: { reason: 'depth', message: `nests deeper than ${MAX_DEPTH} levels` } };
  let finite = true;
  let doc;
  try {
    doc = JSON.parse(text, (_key, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) finite = false;
      return v;
    });
  } catch (err) {
    return { doc: undefined, error: { reason: 'syntax', message: err instanceof Error ? err.message : valueText(err, { quote: false }) } };
  }
  if (!finite) return { doc: undefined, error: { reason: 'finite', message: 'holds a number that is not finite' } };
  return { doc, error: null };
}

/**
 * @param {unknown} value
 * @returns {value is Array<{ id: string }>}
 */
function isRecordList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((v) => v !== null && typeof v === 'object' && !Array.isArray(v) && typeof v.id === 'string');
}

/**
 * @param {string} key
 * @param {string} ownKey the key of the object that holds `key`
 * @returns {boolean} whether the value under `key` is free data whose order has a meaning
 */
function isFreeData(key, ownKey) {
  return key === 'extension' || (key === 'options' && ownKey === 'check');
}

/**
 * @param {unknown} value
 * @param {string} pointer
 * @param {string} ownKey
 * @returns {string | null} the first list of records that is not sorted by id
 */
function unsortedRecords(value, pointer, ownKey) {
  if (value === null || typeof value !== 'object') return null;
  if (isRecordList(value)) {
    for (let i = 1; i < value.length; i++) {
      const prev = /** @type {{ id: string }} */ (value[i - 1]).id;
      const cur = /** @type {{ id: string }} */ (value[i]).id;
      if (compareStrings(prev, cur) > 0) return `${pointer || '/'} lists ${cur} after ${prev}`;
    }
  }
  const entries = Array.isArray(value) ? value.map((v, i) => /** @type {[string, unknown]} */ ([`${i}`, v])) : Object.entries(value);
  for (const [key, child] of entries) {
    if (!Array.isArray(value) && isFreeData(key, ownKey)) continue;
    const found = unsortedRecords(child, `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`, key);
    if (found) return found;
  }
  return null;
}

/**
 * @param {unknown} value a value that nests at most MAX_DEPTH levels
 * @param {string} [ownKey]
 * @returns {unknown} a copy with every list of records sorted by id; free data is kept as it is
 */
export function sortRecords(value, ownKey = '') {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.map((v, i) => sortRecords(v, `${i}`));
    return isRecordList(items) ? [...items].sort((a, b) => compareStrings(a.id, b.id)) : items;
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, isFreeData(k, ownKey) ? v : sortRecords(v, k)]));
}

/**
 * Why a text is not the canonical form of the value it holds, or null: two-space indentation,
 * LF line ends, one final newline, every key once, and every list of records sorted by id.
 * @param {string} text
 * @param {unknown} value parsed from `text`, nesting at most MAX_DEPTH levels
 * @returns {string | null}
 */
export function canonicalProblem(text, value) {
  if (text !== `${JSON.stringify(value, null, 2)}\n`) return 'is not in canonical form (two-space indentation, LF line ends, one final newline, every key once)';
  const unsorted = unsortedRecords(value, '', '');
  return unsorted ? `is not in canonical form: ${unsorted} (records are sorted by id)` : null;
}

/** @type {Map<string, SchemaObject>} */
const schemas = new Map();

/**
 * @param {'baseline' | 'exceptions' | 'approvals'} name
 * @returns {SchemaObject}
 */
function schemaOf(name) {
  let schema = schemas.get(name);
  if (!schema) {
    schema = JSON.parse(readFileSync(new URL(`../../schemas/${name}.v2.json`, import.meta.url), 'utf8'));
    schemas.set(name, /** @type {SchemaObject} */ (schema));
  }
  return /** @type {SchemaObject} */ (schema);
}

/**
 * @param {string} text
 * @param {'baseline' | 'exceptions' | 'approvals'} name
 * @returns {{ doc: any, problems: string[] }}
 */
function parseDocument(text, name) {
  const parsed = parseJson(text);
  if (parsed.error) return { doc: null, problems: [parsed.error.reason === 'syntax' ? `is not JSON (${parsed.error.message})` : parsed.error.message] };
  const doc = parsed.doc;
  const errors = validate(doc, schemaOf(name));
  return { doc: errors.length === 0 ? doc : null, problems: errors.map((e) => `${e.pointer || '/'} ${e.message}`) };
}

/** @returns {Baseline} */
export function emptyBaseline() {
  return { schema_version: 2, entries: [] };
}

/**
 * @param {string} text the text of `.square2/baseline.json`
 * @returns {{ baseline: Baseline, problems: string[] }}
 */
export function parseBaseline(text) {
  const { doc, problems } = parseDocument(text, 'baseline');
  if (!doc) return { baseline: emptyBaseline(), problems };
  /** @type {BaselineEntry[]} */
  const entries = doc.entries;
  entries.forEach((e, i) => {
    const at = `entry ${i} (${e.guardrail} ${e.path})`;
    if (hasControlChar(e.subject)) problems.push(`${at} subject contains a control character`);
    else if (e.subject !== normalizeSubject(e.subject)) problems.push(`${at} subject is not normalized`);
    let posix = null;
    try {
      posix = findingPath(e.path);
    } catch (err) {
      if (!(err instanceof PathError)) throw err;
      problems.push(`${at} ${err.message}`);
    }
    if (posix !== null && posix !== e.path) problems.push(`${at} path is not a normalized POSIX path`);
    if (!Number.isSafeInteger(e.count)) problems.push(`${at} count exceeds the safe integer range`);
    if (posix !== null && !hasControlChar(e.subject) && fingerprint(e.guardrail, e.path, e.subject) !== e.fingerprint) {
      problems.push(`${at} fingerprint does not match its guardrail, path and subject`);
    }
    const prev = entries[i - 1];
    if (prev && compareStrings(prev.fingerprint, e.fingerprint) >= 0) {
      problems.push(prev.fingerprint === e.fingerprint ? `entry ${i} repeats the fingerprint ${e.fingerprint}` : `entry ${i} is out of order (entries are sorted by fingerprint)`);
    }
  });
  return { baseline: problems.length === 0 ? { schema_version: 2, entries } : emptyBaseline(), problems };
}

/**
 * @param {string} scope
 * @returns {boolean} whether every segment of the raw text is wildcard-only (`*`, `**`, `**\/?*`,
 * `*?`, …) or `.`, so the scope would match any path at that depth or deeper
 */
function wildcardOnly(scope) {
  const segs = scope.trim().replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
  return segs.length === 0 || segs.every((seg) => /^[*?]+$/.test(seg) && seg.includes('*'));
}

/**
 * @param {string} scope
 * @returns {string | null} the scope as it is stored (trimmed, POSIX, without `./`), or null when it is no repository path
 */
function storedScope(scope) {
  try {
    return toPosixPath(scope.trim());
  } catch (err) {
    if (err instanceof PathError) return null;
    throw err;
  }
}

/**
 * True when every segment of the raw text is wildcard-only, or when the scope as it is stored
 * compiles and some alternative of it holds no literal character other than `/` and `.`: such a
 * scope matches nearly every path.
 * @param {string} scope
 * @returns {boolean}
 */
export function isOverWideScope(scope) {
  if (wildcardOnly(scope)) return true;
  const stored = storedScope(scope);
  return stored !== null && globProblem(stored) === null && !globHasLiteral(stored);
}

/**
 * @param {string} text the text of `.square2/exceptions.json`
 * @param {{ guardrails: ReadonlyArray<{ id: string, state: string }>, today: string, maxTtlDays: number }} opts
 * @returns {{ exceptions: Exception[], problems: string[] }} the valid exceptions, sorted by id
 */
export function parseExceptions(text, opts) {
  if (!isIsoDate(opts.today)) throw new TypeError('parseExceptions requires today as YYYY-MM-DD');
  const { doc, problems } = parseDocument(text, 'exceptions');
  if (!doc) return { exceptions: [], problems };
  const states = new Map(opts.guardrails.map((g) => [g.id, g.state]));
  /** @type {Exception[]} */
  const raw = doc.exceptions;
  /** @type {Map<string, number>} */
  const idCount = new Map();
  for (const e of raw) idCount.set(e.id, (idCount.get(e.id) ?? 0) + 1);
  /** @type {Exception[]} */
  const valid = [];
  for (const e of raw) {
    /** @type {string[]} */
    const why = [];
    if ((idCount.get(e.id) ?? 0) > 1) why.push('duplicate id');
    const state = states.get(e.guardrail);
    if (state === undefined) why.push(`names the unknown guardrail ${e.guardrail}`);
    else if (state !== 'enforce') why.push(`names the guardrail ${e.guardrail}, which is in ${state}, not in enforce`);
    let scope = null;
    if (hasControlChar(e.scope)) why.push(`scope ${JSON.stringify(e.scope)} contains a control character`);
    else if (wildcardOnly(e.scope)) why.push(`scope ${JSON.stringify(e.scope)} is too wide`);
    else {
      scope = storedScope(e.scope);
      const malformed = scope === null ? null : globProblem(scope);
      if (scope === null) why.push(`scope ${JSON.stringify(e.scope)} is not a repo-relative glob`);
      else if (malformed !== null) {
        why.push(`scope ${JSON.stringify(e.scope)} is malformed: ${malformed}`);
        scope = null;
      } else if (!globHasLiteral(scope)) {
        why.push(`scope ${JSON.stringify(e.scope)} is too wide`);
        scope = null;
      }
    }
    if (e.renews !== undefined && e.renews === e.id) why.push('renews must name a different id');
    if (!isIsoDate(e.created_at)) why.push('created_at must be YYYY-MM-DD');
    if (!isIsoDate(e.expires_at)) why.push('expires_at must be YYYY-MM-DD');
    if (isIsoDate(e.created_at) && isIsoDate(e.expires_at)) {
      const ttl = daysBetween(e.created_at, e.expires_at);
      if (daysBetween(opts.today, e.created_at) > 0) why.push('created_at is in the future');
      if (ttl < 0) why.push('expires_at is before created_at');
      else if (ttl > opts.maxTtlDays) why.push(`TTL ${ttl} days exceeds the cap of ${opts.maxTtlDays} (max_exception_ttl_days)`);
    }
    if (why.length > 0) {
      problems.push(`exception ${e.id} ${why.join('; ')}`);
      continue;
    }
    valid.push({ ...e, scope: /** @type {string} */ (scope) });
  }
  valid.sort((a, b) => compareStrings(a.id, b.id));
  return { exceptions: valid, problems };
}

/**
 * Live through the end of `expires_at` (UTC); expired on any later date.
 * @param {{ expires_at: string }} exception
 * @param {string} today YYYY-MM-DD
 * @returns {boolean}
 */
export function isExpired(exception, today) {
  return daysBetween(exception.expires_at, today) > 0;
}

/**
 * @template {{ expires_at: string }} T
 * @param {readonly T[]} exceptions
 * @param {string} today
 * @returns {{ live: T[], expired: T[] }}
 */
export function splitByExpiry(exceptions, today) {
  return { live: exceptions.filter((x) => !isExpired(x, today)), expired: exceptions.filter((x) => isExpired(x, today)) };
}

/**
 * @param {string} text the text of `.square2/approvals.json`
 * @returns {{ approvals: Approval[], problems: string[] }}
 */
export function parseApprovals(text) {
  const { doc, problems } = parseDocument(text, 'approvals');
  if (!doc) return { approvals: [], problems };
  /** @type {Approval[]} */
  const approvals = doc.approvals;
  /** @type {Set<string>} */
  const seen = new Set();
  for (const a of approvals) {
    if (seen.has(a.id)) problems.push(`approval ${a.id} duplicate id`);
    seen.add(a.id);
    if (!isIsoDate(a.date)) problems.push(`approval ${a.id} date must be YYYY-MM-DD`);
  }
  return { approvals: problems.length === 0 ? approvals : [], problems };
}
