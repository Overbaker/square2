import { compareStrings } from '../base/canonical-json.mjs';
import { globProblem } from '../base/glob.mjs';

/** @typedef {'proposed'|'observe'|'enforce'|'demoted'|'retired'} State */
/** @typedef {{ kind: 'failure', commit: string, replay: string } | { kind: 'decision', anchor: string }} Proof */
/**
 * @typedef {object} Guardrail
 * @property {string} id
 * @property {'engine'|'builtin'|'external'} kind
 * @property {State} state
 * @property {'author'|'gate'|'tests'|'review'|'human'} layer
 * @property {'invariant'|'crutch'} class
 * @property {1|2|3|4} level
 * @property {string} owner
 * @property {string} law
 * @property {Proof|null} proof
 * @property {{ engine: string, options?: Record<string, unknown> } | { external: 'test'|'type'|'review'|'process'|'prose'|'build', command?: string }} [check]
 * @property {string[]} [scope]
 * @property {string[]} [exclude]
 * @property {string} [instead]
 * @property {boolean} [require_reason]
 * @property {string} [retire_when]
 * @property {string} [retire_only_when]
 * @property {string} [compensates_for]
 * @property {string} [measure]
 * @property {string} [note]
 */

export const STATES = Object.freeze(/** @type {const} */ (['retired', 'demoted', 'proposed', 'observe', 'enforce']));

/** @type {Readonly<Record<State, number>>} */
export const STATE_RANK = Object.freeze({ retired: 0, demoted: 1, proposed: 2, observe: 3, enforce: 4 });

export const KINDS = Object.freeze(/** @type {const} */ (['builtin', 'engine', 'external']));

export const BUILTIN_IDS = Object.freeze([
  'ARCH-UNIT', 'ARCH-EXPORTS', 'ARCH-TSCONFIG', 'ARCH-GENERATED', 'ARCH-REGISTRY', 'ARCH-RESERVED', 'ARCH-SYNC', 'ARCH-LEDGER', 'ARCH-POLICY',
]);

export const ENGINES = Object.freeze(['command', 'depcruise', 'eslint', 'pattern', 'ruff', 'suppressions']);

export const EXTERNAL_RUNNERS = Object.freeze(['build', 'process', 'prose', 'review', 'test', 'type']);

export const ID_PATTERN = /^[A-Za-z0-9]+(-[A-Za-z0-9]+)+$/;

export const RESERVED_PREFIX = 'ARCH-';

export const MAX_PATTERN_LENGTH = 500;

/**
 * @param {{ state: string }} guardrail
 * @returns {boolean} whether the guardrail runs (state observe or enforce)
 */
export function runs(guardrail) {
  return guardrail.state === 'observe' || guardrail.state === 'enforce';
}

/**
 * Why `pattern` engine options are unsafe or invalid, or null. Patterns are
 * JavaScript regexes up to 500 characters with flags from `imsu`; nested
 * quantifiers and backreferences are rejected so matching stays linear in
 * practice.
 * @param {Record<string, unknown>} options
 * @returns {string | null}
 */
export function patternOptionsProblem(options) {
  for (const key of Object.keys(options)) {
    if (!['pattern', 'flags', 'require_absent', 'message'].includes(key)) return `unknown pattern option ${key}`;
  }
  if (typeof options.flags !== 'undefined' && !(typeof options.flags === 'string' && /^[imsu]*$/.test(options.flags) && new Set(options.flags).size === options.flags.length)) {
    return 'flags may only use i, m, s and u';
  }
  if (options.message !== undefined && typeof options.message !== 'string') return 'message must be text';
  for (const key of ['pattern', 'require_absent']) {
    const v = options[key];
    if (v === undefined && key === 'require_absent') continue;
    if (typeof v !== 'string' || v === '') return `${key} must be a non-empty regex`;
    if (v.length > MAX_PATTERN_LENGTH) return `${key} is longer than ${MAX_PATTERN_LENGTH} characters`;
    if (/\\[1-9]|\\k</.test(v)) return `${key} uses a backreference`;
    if (/\((?:[^()\\]|\\.)*(?:[*+]|\{\d+,\d*\})(?:[^()\\]|\\.)*\)(?:[*+?]|\{\d+,?\d*\})/.test(v)) return `${key} has a nested quantifier`;
    try {
      new RegExp(v, typeof options.flags === 'string' ? options.flags : '');
    } catch (err) {
      return `${key} is not a valid regex: ${err instanceof Error ? err.message : 'error'}`;
    }
  }
  return null;
}

/**
 * @param {unknown} text
 * @returns {boolean} whether the text is one non-empty line
 */
function oneLine(text) {
  return typeof text === 'string' && text.trim() !== '' && !/[\r\n\u2028\u2029]/.test(text);
}

/**
 * The record rules that the schema cannot say, for one schema-valid guardrail.
 * @param {Guardrail} g
 * @returns {string[]} problem texts, each naming the guardrail
 */
export function guardrailProblems(g) {
  /** @type {string[]} */
  const out = [];
  const name = `guardrail ${g.id}`;
  /** @param {string} text */
  const fail = (text) => out.push(`${name} ${text}`);
  if (!ID_PATTERN.test(g.id)) fail(`has an invalid id (it must match ${ID_PATTERN.source})`);
  if (g.id.startsWith(RESERVED_PREFIX) && g.kind !== 'builtin') fail(`uses the prefix ${RESERVED_PREFIX}, which belongs to kind builtin`);
  if (g.kind === 'builtin' && !BUILTIN_IDS.includes(g.id)) fail(`is of kind builtin, but ${g.id} is no built-in id (${BUILTIN_IDS.join(', ')})`);
  if (!oneLine(g.law)) fail('needs a law of one non-empty line');
  if (runs(g) && (g.proof === null || g.proof === undefined)) fail(`is in ${g.state} without a proof`);
  if ((g.kind === 'engine' || g.kind === 'builtin') && g.layer !== 'gate') fail(`is of kind ${g.kind}, which the tool runs, so its layer is gate (not ${g.layer})`);
  if (g.kind !== 'engine' && g.exclude !== undefined) fail('has an exclude, which only kind engine knows');
  if (g.instead !== undefined && !oneLine(g.instead)) fail('has an instead that is not one non-empty line');
  const check = /** @type {Record<string, unknown> | undefined} */ (g.check);
  const engine = check && typeof check.engine === 'string' ? check.engine : undefined;
  if (g.kind === 'engine') {
    if (check && check.external !== undefined) fail('is of kind engine, but its check names an external runner');
    if (engine !== undefined && !ENGINES.includes(engine)) fail(`names the unknown engine ${engine} (use one of ${ENGINES.join(', ')})`);
    if (runs(g)) {
      if (engine === undefined) fail(`is in ${g.state} without check.engine`);
      if (!g.scope || g.scope.length === 0) fail(`is in ${g.state} without a scope`);
      if (g.instead === undefined) fail(`is in ${g.state} without an instead`);
    }
    if (engine === 'pattern') {
      const problem = patternOptionsProblem(/** @type {Record<string, unknown>} */ ((/** @type {{ options?: unknown }} */ (check)).options ?? {}));
      if (problem) fail(`has invalid pattern options: ${problem}`);
    }
  }
  if (g.kind === 'external' && !(check && typeof check.external === 'string')) fail('is of kind external without check.external');
  if (g.kind === 'builtin') {
    if (check !== undefined) fail('is of kind builtin and may not have a check');
    if (g.scope !== undefined) fail('is of kind builtin and may not have a scope');
  }
  if (g.kind === 'external' && g.scope !== undefined) fail('is of kind external and may not have a scope');
  if (g.require_reason !== undefined && engine !== 'suppressions') fail('has require_reason, which only the engine suppressions knows');
  for (const [field, globs] of /** @type {Array<[string, string[] | undefined]>} */ ([['scope', g.scope], ['exclude', g.exclude]])) {
    for (const glob of globs ?? []) {
      const problem = globProblem(glob);
      if (problem) fail(`${field} glob ${JSON.stringify(glob)} ${problem}`);
      else if (glob.normalize('NFC') !== glob) fail(`${field} glob ${JSON.stringify(glob)} is not in the composed form of Unicode (NFC), so it matches no path`);
    }
  }
  return out;
}

/**
 * Ids used more than once, within one file or over both guardrail files.
 * @param {Array<{ file: string, guardrails: Array<{ id: string }> }>} sources
 * @returns {string[]}
 */
export function duplicateIdProblems(sources) {
  /** @type {Map<string, string[]>} */
  const where = new Map();
  for (const { file, guardrails } of sources) {
    for (const g of guardrails) {
      if (typeof g.id !== 'string') continue;
      where.set(g.id, [...(where.get(g.id) ?? []), file]);
    }
  }
  /** @type {string[]} */
  const out = [];
  for (const [id, files] of [...where.entries()].sort((a, b) => compareStrings(a[0], b[0]))) {
    if (files.length < 2) continue;
    const distinct = [...new Set(files)];
    out.push(distinct.length === 1
      ? `guardrail ${id} is defined ${files.length} times in ${distinct[0]}`
      : `guardrail ${id} is defined in both ${distinct.join(' and ')}`);
  }
  return out;
}

/**
 * @param {readonly Guardrail[]} guardrails
 * @returns {Guardrail[]} sorted by id
 */
export function sortGuardrails(guardrails) {
  return [...guardrails].sort((a, b) => compareStrings(a.id, b.id));
}
