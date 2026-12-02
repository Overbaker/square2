/**
 * A JSON Schema (2020-12) subset validator. Supported keywords: type, enum, const, pattern,
 * minLength, minimum, maximum, required, properties, additionalProperties, propertyNames, items,
 * minItems, maxItems, uniqueItems, $ref (local `#/$defs/…`), $defs, allOf, anyOf, oneOf, not.
 * Annotations ($schema, $id, $comment, title, description, default, examples and x-policy) are ignored by validation.
 * A schema using any other keyword is rejected, so no keyword is silently skipped.
 */

/** @typedef {{ [key: string]: unknown }} SchemaObject */
/** @typedef {{ pointer: string, message: string }} SchemaError */

const ANNOTATIONS = new Set(['$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', 'x-policy']);
const KEYWORDS = new Set([
  'type', 'enum', 'const', 'pattern', 'minLength', 'minimum', 'maximum', 'required', 'properties',
  'additionalProperties', 'propertyNames', 'items', 'minItems', 'maxItems', 'uniqueItems', '$ref', '$defs',
  'allOf', 'anyOf', 'oneOf', 'not',
]);

export class SchemaDefinitionError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'SchemaDefinitionError';
  }
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function deepEqual(a, b) {
  if (a === b) return true;
  if (typeOf(a) !== typeOf(b) || a === null || typeof a !== 'object') return false;
  if (Array.isArray(a)) {
    const other = /** @type {unknown[]} */ (b);
    return a.length === other.length && a.every((v, i) => deepEqual(v, other[i]));
  }
  const ka = Object.keys(/** @type {object} */ (a)).sort();
  const kb = Object.keys(/** @type {object} */ (b)).sort();
  return ka.length === kb.length && ka.every((k, i) => k === kb[i]
    && deepEqual(/** @type {Record<string, unknown>} */ (a)[k], /** @type {Record<string, unknown>} */ (b)[k]));
}

/**
 * @param {string} segment
 * @returns {string}
 */
function escapePointer(segment) {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/**
 * @param {SchemaObject} root
 * @param {string} ref
 * @returns {SchemaObject}
 */
function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new SchemaDefinitionError(`only local $ref is supported: ${ref}`);
  /** @type {unknown} */
  let node = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) throw new SchemaDefinitionError(`unresolved $ref ${ref}`);
    node = /** @type {Record<string, unknown>} */ (node)[key];
  }
  if (!node || typeof node !== 'object') throw new SchemaDefinitionError(`$ref ${ref} is not a schema`);
  return /** @type {SchemaObject} */ (node);
}

/**
 * @param {unknown} value
 * @param {SchemaObject | boolean} schema
 * @param {SchemaObject} root
 * @param {string} pointer
 * @param {SchemaError[]} errors
 */
function check(value, schema, root, pointer, errors) {
  if (schema === true) return;
  if (schema === false) {
    errors.push({ pointer, message: 'is not allowed' });
    return;
  }
  for (const key of Object.keys(schema)) {
    if (!KEYWORDS.has(key) && !ANNOTATIONS.has(key)) throw new SchemaDefinitionError(`unsupported schema keyword "${key}" at ${pointer || '/'}`);
  }
  if (typeof schema.$ref === 'string') check(value, resolveRef(root, schema.$ref), root, pointer, errors);
  const t = typeOf(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((wanted) => wanted === t || (wanted === 'number' && t === 'integer'));
    if (!ok) {
      errors.push({ pointer, message: `must be ${types.join(' or ')} (is ${t})` });
      return;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => deepEqual(e, value))) {
    errors.push({ pointer, message: `must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}` });
  }
  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    errors.push({ pointer, message: `must be ${JSON.stringify(schema.const)}` });
  }
  if (t === 'string') {
    const s = /** @type {string} */ (value);
    if (typeof schema.minLength === 'number' && shorterThan(s, schema.minLength)) errors.push({ pointer, message: `must have at least ${schema.minLength} characters` });
    if (typeof schema.pattern === 'string') {
      if (s.length > 2 * MAX_PATTERN_INPUT || (s.length > MAX_PATTERN_INPUT && moreCodePoints(s, MAX_PATTERN_INPUT))) errors.push({ pointer, message: `must have at most ${MAX_PATTERN_INPUT} characters` });
      else if (!new RegExp(schema.pattern, 'u').test(s)) errors.push({ pointer, message: `must match ${schema.pattern}` });
    }
  }
  if (t === 'integer' || t === 'number') {
    const n = /** @type {number} */ (value);
    if (typeof schema.minimum === 'number' && n < schema.minimum) errors.push({ pointer, message: `must be >= ${schema.minimum}` });
    if (typeof schema.maximum === 'number' && n > schema.maximum) errors.push({ pointer, message: `must be <= ${schema.maximum}` });
  }
  if (t === 'array') {
    const items = /** @type {unknown[]} */ (value);
    if (typeof schema.minItems === 'number' && items.length < schema.minItems) errors.push({ pointer, message: `must have at least ${schema.minItems} item(s)` });
    if (typeof schema.maxItems === 'number' && items.length > schema.maxItems) errors.push({ pointer, message: `must have at most ${schema.maxItems} item(s)` });
    if (schema.uniqueItems === true) {
      items.forEach((item, i) => {
        if (items.slice(0, i).some((prev) => deepEqual(prev, item))) errors.push({ pointer: `${pointer}/${i}`, message: 'duplicates an earlier item' });
      });
    }
    if (schema.items !== undefined) {
      items.forEach((item, i) => check(item, /** @type {SchemaObject | boolean} */ (schema.items), root, `${pointer}/${i}`, errors));
    }
  }
  if (t === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (value);
    const properties = /** @type {Record<string, SchemaObject | boolean>} */ (schema.properties ?? {});
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) if (!Object.hasOwn(obj, key)) errors.push({ pointer, message: `lacks required property "${key}"` });
    }
    for (const [key, child] of Object.entries(obj)) {
      const childPointer = `${pointer}/${escapePointer(key)}`;
      if (schema.propertyNames !== undefined) check(key, /** @type {SchemaObject | boolean} */ (schema.propertyNames), root, childPointer, errors);
      if (Object.hasOwn(properties, key)) check(child, /** @type {SchemaObject | boolean} */ (properties[key]), root, childPointer, errors);
      else if (schema.additionalProperties === false) errors.push({ pointer: childPointer, message: 'is not an allowed property' });
      else if (schema.additionalProperties !== undefined) check(child, /** @type {SchemaObject | boolean} */ (schema.additionalProperties), root, childPointer, errors);
    }
  }
  if (Array.isArray(schema.allOf)) for (const sub of schema.allOf) check(value, sub, root, pointer, errors);
  if (Array.isArray(schema.anyOf)) {
    const passing = schema.anyOf.filter((sub) => validate(value, sub, root, pointer).length === 0);
    if (passing.length === 0) errors.push({ pointer, message: describeAlternatives(value, schema.anyOf, root, pointer, 'any') });
  }
  if (Array.isArray(schema.oneOf)) {
    const passing = schema.oneOf.filter((sub) => validate(value, sub, root, pointer).length === 0);
    if (passing.length !== 1) {
      errors.push({ pointer, message: passing.length === 0 ? describeAlternatives(value, schema.oneOf, root, pointer, 'one') : `matches ${passing.length} alternatives, expected exactly one` });
    }
  }
  if (schema.not !== undefined && validate(value, /** @type {SchemaObject | boolean} */ (schema.not), root, pointer).length === 0) {
    errors.push({ pointer, message: 'matches a forbidden form' });
  }
}

/**
 * @param {unknown} value
 * @param {Array<SchemaObject | boolean>} alternatives
 * @param {SchemaObject} root
 * @param {string} pointer
 * @param {string} kind
 * @returns {string}
 */
function describeAlternatives(value, alternatives, root, pointer, kind) {
  const first = alternatives.map((sub) => validate(value, sub, root, pointer)[0]).filter(Boolean);
  const hints = first.map((e) => `${/** @type {SchemaError} */ (e).pointer || '/'} ${/** @type {SchemaError} */ (e).message}`);
  return `must match ${kind} of ${alternatives.length} alternatives (${hints.join('; ')})`;
}

/** The longest text a pattern runs on; a longer text is an error of its own. */
export const MAX_PATTERN_INPUT = 1_048_576;

/**
 * @param {string} s
 * @param {number} limit
 * @returns {boolean} whether the text has more than `limit` code points; counting stops past the limit
 */
function moreCodePoints(s, limit) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    if (++n > limit) return true;
  }
  return false;
}

/**
 * @param {string} s
 * @param {number} min
 * @returns {boolean} whether the text has fewer than `min` code points
 */
function shorterThan(s, min) {
  if (s.length < min) return true;
  if (s.length >= 2 * min) return false;
  return !moreCodePoints(s, min - 1);
}

/**
 * @param {unknown} value
 * @param {SchemaObject | boolean} schema
 * @param {SchemaObject} [root] schema that `$ref` resolves against (default: `schema`)
 * @param {string} [pointer]
 * @returns {SchemaError[]}
 */
export function validate(value, schema, root, pointer = '') {
  /** @type {SchemaError[]} */
  const errors = [];
  const base = root ?? (typeof schema === 'object' ? schema : {});
  check(value, schema, base, pointer, errors);
  return errors;
}
