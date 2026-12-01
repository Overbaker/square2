import { compareStrings } from '../base/canonical-json.mjs';
import { ToolError, valueText } from '../base/diagnostics.mjs';
import { FingerprintInputError, findingPath, fingerprint, hasControlChar, normalizeSubject } from '../base/fingerprint.mjs';

/**
 * @param {string} path a path as a check gave it
 * @returns {'absolute' | 'climbs' | null} whether it is absolute, climbs out with a `..` segment, or neither
 */
function outside(path) {
  if (/^(?:[\\/]|[A-Za-z]:)/.test(path)) return 'absolute';
  return path.split(/[\\/]/).includes('..') ? 'climbs' : null;
}

/** @typedef {import('../checks/index.mjs').RawFinding} RawFinding */

/**
 * A raw finding with its fingerprint, before classification.
 * @typedef {object} FinalFinding
 * @property {string} guardrail
 * @property {string} path
 * @property {string} subject normalised
 * @property {number | null} line
 * @property {string} message one line
 * @property {string} instead one line
 * @property {string} fingerprint sha256(guardrail NUL path NUL subject)
 * @property {number} occurrence 0-based index among equal fingerprints, in the order of their lines
 */

/**
 * @typedef {'new' | 'baselined' | 'excepted' | 'advisory'} FindingClass
 */

/**
 * @typedef {FinalFinding & { class: FindingClass, exception?: string }} Finding
 */

const ENGINE_FAILED = 'S2-ENGINE-FAILED';
const ENGINE_INSTEAD = 'make the check report a planned guardrail id, a repository-relative POSIX path and a text subject';
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const BREAKS = /\s*(?:\r\n|[\r\n\u000b\u000c\u0085\u2028\u2029])\s*/g;

/**
 * @param {unknown} text
 * @returns {string} the text on one line: every line break with the white space around it becomes one space
 */
export function oneLine(text) {
  if (typeof text !== 'string') return '';
  return text.replace(BREAKS, ' ').trim();
}

/**
 * @param {number | null} a
 * @param {number | null} b
 * @returns {number}
 */
function compareLines(a, b) {
  return (a ?? Number.MAX_SAFE_INTEGER) - (b ?? Number.MAX_SAFE_INTEGER);
}

/**
 * Guardrail, path, line, subject; then occurrence, message and instead, so the order is total.
 * @param {FinalFinding} a
 * @param {FinalFinding} b
 * @returns {number}
 */
export function compareFindings(a, b) {
  return (
    compareStrings(a.guardrail, b.guardrail) ||
    compareStrings(a.path, b.path) ||
    compareLines(a.line, b.line) ||
    compareStrings(a.subject, b.subject) ||
    a.occurrence - b.occurrence ||
    compareStrings(a.message, b.message) ||
    compareStrings(a.instead, b.instead)
  );
}

/**
 * @param {Omit<FinalFinding, 'occurrence'>} a
 * @param {Omit<FinalFinding, 'occurrence'>} b
 * @returns {number}
 */
function comparePosition(a, b) {
  return compareLines(a.line, b.line) || compareStrings(a.message, b.message) || compareStrings(a.instead, b.instead);
}

/**
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {ToolError}
 */
function engineFailed(message, cause) {
  const err = new ToolError(ENGINE_FAILED, message, ENGINE_INSTEAD);
  if (cause !== undefined) err.cause = cause;
  return err;
}

/**
 * @param {unknown} n
 * @returns {number | null}
 */
function lineOf(n) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 ? n : null;
}

/**
 * @param {string} guardrail
 * @param {string} path
 * @param {string} subject normalised
 * @returns {{ path: string, print: string }}
 */
function located(guardrail, path, subject) {
  if (hasControlChar(subject)) throw new FingerprintInputError(`control character in subject ${JSON.stringify(subject)}`);
  if (LONE_SURROGATE.test(subject)) throw new FingerprintInputError(`lone surrogate in subject ${JSON.stringify(subject)}`);
  if (LONE_SURROGATE.test(path)) throw new FingerprintInputError(`lone surrogate in path ${JSON.stringify(path)}`);
  const where = findingPath(path);
  return { path: where, print: fingerprint(guardrail, where, subject) };
}

/**
 * Fingerprint what the checks returned and give equal fingerprints an occurrence index in the
 * order of their lines. The result is sorted by compareFindings and does not depend on the order
 * of the input.
 * @param {readonly RawFinding[]} raw
 * @param {ReadonlyArray<{ id: string, instead?: string }>} guardrails the guardrails the findings may name
 * @returns {FinalFinding[]}
 */
export function finalizeFindings(raw, guardrails) {
  if (!Array.isArray(raw)) throw engineFailed('the findings of a check must be a list');
  if (!Array.isArray(guardrails)) throw engineFailed('the guardrails of the run must be a list');
  /** @type {Map<string, string>} */
  const insteadOf = new Map();
  guardrails.forEach((g, i) => {
    if (g === null || typeof g !== 'object' || typeof g.id !== 'string') throw engineFailed(`guardrail ${i} of the run is no record with a text id`);
    insteadOf.set(g.id, oneLine(g.instead));
  });
  /** @type {Map<string, Omit<FinalFinding, 'occurrence'>[]>} */
  const groups = new Map();
  for (const [index, r] of raw.entries()) {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) throw engineFailed(`finding ${index} must be an object`);
    if (typeof r.guardrail !== 'string' || typeof r.path !== 'string' || typeof r.subject !== 'string') {
      throw engineFailed(`finding ${index} (${valueText(r.guardrail)} ${valueText(r.path)}) needs a text guardrail, path and subject`);
    }
    const own = insteadOf.get(r.guardrail);
    if (own === undefined) throw engineFailed(`a finding names the guardrail ${JSON.stringify(r.guardrail)}, which this run did not plan`);
    const subject = normalizeSubject(r.subject);
    let path;
    let print;
    try {
      ({ path, print } = located(r.guardrail, r.path, subject));
    } catch (err) {
      if (!(err instanceof FingerprintInputError)) throw err;
      const where = outside(r.path);
      if (where === 'absolute') throw engineFailed(`finding ${index} (${r.guardrail} ${JSON.stringify(r.path)}): its path lies outside the repository`, err);
      if (where === 'climbs') throw engineFailed(`finding ${index} (${r.guardrail}): its path lies outside the repository`, err);
      throw engineFailed(`finding ${index} (${r.guardrail} ${JSON.stringify(r.path)}): ${err.message}`, err);
    }
    const instead = oneLine(r.instead);
    const f = {
      guardrail: r.guardrail,
      path,
      subject,
      line: lineOf(r.line),
      message: oneLine(r.message),
      instead: instead !== '' ? instead : own,
      fingerprint: print,
    };
    const list = groups.get(print);
    if (list) list.push(f);
    else groups.set(print, [f]);
  }
  /** @type {FinalFinding[]} */
  const out = [];
  for (const list of groups.values()) {
    list.sort(comparePosition);
    list.forEach((f, occurrence) => out.push({ ...f, occurrence }));
  }
  return out.sort(compareFindings);
}
