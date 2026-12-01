import { readFileSync } from 'node:fs';
import { canonicalDocument, canonicalStringify, compareStrings } from '../base/canonical-json.mjs';
import { EXIT_CANNOT_RUN, EXIT_FINDINGS, EXIT_OK, ToolError, escapeLine, formatDiagnostic, formatFinding } from '../base/diagnostics.mjs';
import { validate } from '../base/schema.mjs';
import { compareFindings } from './finding.mjs';

/** @typedef {import('./finding.mjs').Finding} Finding */
/** @typedef {import('./classify.mjs').Classification} Classification */
/** @typedef {import('./classify.mjs').StaleEntry} StaleEntry */

export const REPORT_SCHEMA_VERSION = 2;
export const STALE_CODE = 'S2-BASELINE-STALE';
export const STALE_INSTEAD = 'run square2 baseline shrink';
export const ADVISORY_PREFIX = 'advisory ';
const ENGINE_FAILED = 'S2-ENGINE-FAILED';
const REPORT_INSTEAD = 'give the report the values that schemas/report.v2.json describes';
const STATE_OF_CLASS = Object.freeze({ advisory: 'observe', new: 'enforce', baselined: 'enforce', excepted: 'enforce' });
const STATS_INSTEAD = 'classify the findings of the planned guardrails only: advisory in observe, new, baselined or excepted in enforce';

/**
 * @typedef {object} GuardrailStats
 * @property {string} state
 * @property {number} hits new + baselined + excepted + advisory
 * @property {number} new
 * @property {number} baselined
 * @property {number} excepted
 * @property {number} advisory
 * @property {boolean} unknown whether a check could not judge the guardrail
 */

/**
 * @typedef {{ base: string, head: string, merged_tree: string, adoption: boolean, changes: Array<[string, unknown, unknown]>, digest: string | null, approval: string | null }} PolicyVerdict
 */

/**
 * @typedef {object} ReportInput
 * @property {'check' | 'judge'} command
 * @property {string} version the version of the tool
 * @property {string | null} head_sha
 * @property {string | null} base_sha
 * @property {string} model_digest
 * @property {{ mode: 'all' | 'only', only: readonly string[] }} plan
 * @property {ReadonlyArray<{ id: string, state: string }>} planned the planned guardrails
 * @property {Iterable<string>} unknown ids of the guardrails that a check could not judge
 * @property {string} today
 * @property {Classification} classification
 * @property {Record<string, string>} engine_versions
 * @property {readonly string[]} diagnostics
 * @property {PolicyVerdict | null} [policy] written for judge only; null for check
 * @property {0 | 1 | 2} [exit_code] default: decide
 */

/**
 * @param {Classification} classification
 * @param {ReadonlyArray<{ id: string, state: string }>} planned
 * @param {Iterable<string>} unknown
 * @returns {Record<string, GuardrailStats>} keyed by guardrail id, in id order
 */
export function guardrailStats(classification, planned, unknown) {
  const unknownIds = new Set(unknown);
  /** @type {Map<string, GuardrailStats>} */
  const acc = new Map();
  for (const g of planned) {
    if (acc.has(g.id)) throw new ToolError(ENGINE_FAILED, `the plan names the guardrail ${g.id} twice`, STATS_INSTEAD);
    acc.set(g.id, { state: g.state, hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0, unknown: unknownIds.has(g.id) });
  }
  for (const f of classification.findings) {
    const s = acc.get(f.guardrail);
    if (!s) throw new ToolError(ENGINE_FAILED, `a finding names the guardrail ${f.guardrail}, which this run did not plan`, STATS_INSTEAD);
    const cls = /** @type {string} */ (f.class);
    const wanted = Object.hasOwn(STATE_OF_CLASS, cls) ? STATE_OF_CLASS[/** @type {keyof typeof STATE_OF_CLASS} */ (cls)] : null;
    if (wanted === null) throw new ToolError(ENGINE_FAILED, `a finding of the guardrail ${f.guardrail} has the class ${JSON.stringify(cls)}, which is no class`, STATS_INSTEAD);
    if (s.state !== wanted) {
      throw new ToolError(ENGINE_FAILED, `a finding of class ${cls} names the guardrail ${f.guardrail}, which is in ${s.state}`, STATS_INSTEAD);
    }
    s[f.class]++;
    s.hits++;
  }
  /** @type {Record<string, GuardrailStats>} */
  const out = {};
  for (const id of [...acc.keys()].sort(compareStrings)) {
    Object.defineProperty(out, id, { value: acc.get(id), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/**
 * 2: a diagnostic, or a guardrail that a check could not judge. 1: a new finding or a stale
 * baseline entry. Otherwise 0.
 * @param {{ diagnostics?: readonly string[], unknown?: Iterable<string>, classification?: Pick<Classification, 'findings' | 'stale'> }} input
 * @returns {0 | 1 | 2}
 */
export function decide({ diagnostics = [], unknown = [], classification }) {
  if (diagnostics.length > 0 || [...unknown].length > 0) return /** @type {2} */ (EXIT_CANNOT_RUN);
  if (classification && (classification.stale.length > 0 || classification.findings.some((f) => f.class === 'new'))) return /** @type {1} */ (EXIT_FINDINGS);
  return /** @type {0} */ (EXIT_OK);
}

/**
 * @param {StaleEntry} s
 * @returns {string}
 */
export function formatStale(s) {
  return formatDiagnostic(STALE_CODE, `${s.path} the baseline lists ${s.count} of ${s.guardrail} (${s.subject}), the tree has ${s.found}`, STALE_INSTEAD);
}

/**
 * The lines of a run: new findings and stale entries on standard output, advisory findings with
 * the prefix `advisory ` on standard error. Each list is sorted; every line is one line.
 * @param {Pick<Classification, 'findings' | 'stale'>} classification
 * @returns {{ stdout: string[], stderr: string[] }}
 */
export function outputLines(classification) {
  /** @type {string[]} */
  const stdout = [];
  /** @type {string[]} */
  const stderr = [];
  for (const f of classification.findings) {
    if (f.class === 'new') stdout.push(formatFinding(f));
    else if (f.class === 'advisory') stderr.push(ADVISORY_PREFIX + formatFinding(f));
  }
  for (const s of classification.stale) stdout.push(formatStale(s));
  return { stdout: stdout.sort(compareStrings), stderr: stderr.sort(compareStrings) };
}

/**
 * @param {Finding} f
 * @returns {Record<string, unknown>}
 */
function reportFinding(f) {
  /** @type {Record<string, unknown>} */
  const out = {
    guardrail: f.guardrail,
    path: f.path,
    subject: f.subject,
    line: f.line,
    message: f.message,
    instead: f.instead,
    fingerprint: f.fingerprint,
    occurrence: f.occurrence,
    class: f.class,
  };
  if (f.class === 'excepted' && f.exception !== undefined) out.exception = f.exception;
  return out;
}

/**
 * @param {readonly string[]} list
 * @returns {string[]}
 */
function sortedUnique(list) {
  return [...new Set(list)].sort(compareStrings);
}

/**
 * @param {string} message
 * @returns {ToolError}
 */
function wrongReport(message) {
  return new ToolError(ENGINE_FAILED, message, REPORT_INSTEAD);
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} list
 * @param {string} name
 */
function checkRecords(list, name) {
  if (!Array.isArray(list)) throw wrongReport(`${name} is not a list`);
  for (let i = 0; i < list.length; i++) if (!isRecord(list[i])) throw wrongReport(`${name} ${i} is no record`);
}

/**
 * The shapes that buildReport walks; the schema checks the values.
 * @param {unknown} input
 */
function checkReportInput(input) {
  if (!isRecord(input)) throw wrongReport('the report input is no record');
  const c = input.classification;
  if (!isRecord(c)) throw wrongReport('the report input has no classification');
  checkRecords(c.findings, 'finding');
  checkRecords(c.stale, 'stale entry');
  checkRecords(c.expired, 'expired exception');
  checkRecords(input.planned, 'planned guardrail');
  if (!isRecord(input.plan) || !Array.isArray(input.plan.only)) throw wrongReport('the plan has no list only');
  if (!(Array.isArray(input.unknown) || input.unknown instanceof Set)) throw wrongReport('unknown is not a list or set of guardrail ids');
  if (!Array.isArray(input.diagnostics)) throw wrongReport('diagnostics is not a list');
  if (!isRecord(input.engine_versions)) throw wrongReport('engine_versions is no record');
  if (input.command === 'judge' && input.policy !== undefined && input.policy !== null && !isRecord(input.policy)) throw wrongReport('the policy verdict is no record');
}

/** @type {import('../base/schema.mjs').SchemaObject | null} */
let schemaCache = null;

/** @returns {import('../base/schema.mjs').SchemaObject} */
function reportSchema() {
  schemaCache ??= /** @type {import('../base/schema.mjs').SchemaObject} */ (JSON.parse(readFileSync(new URL('../../schemas/report.v2.json', import.meta.url), 'utf8')));
  return schemaCache;
}

/**
 * A copy that JSON can hold: undefined or a hole in a list and a number that is not finite become
 * null, -0 becomes 0, an undefined property is left out, every other own key stays an own key (also
 * `__proto__`); anything else that JSON cannot hold is null.
 * @param {unknown} value
 * @param {Set<object>} [path] the objects that hold the value
 * @returns {unknown}
 */
export function jsonSafe(value, path = new Set()) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return null;
  if (path.has(value)) throw new ToolError(ENGINE_FAILED, 'a value of the report holds itself', REPORT_INSTEAD);
  if (path.size >= 64) throw new ToolError(ENGINE_FAILED, 'a value of the report nests deeper than 64 levels', REPORT_INSTEAD);
  path.add(value);
  /** @type {unknown} */
  let out;
  if (Array.isArray(value)) {
    const list = [];
    for (let i = 0; i < value.length; i++) list.push(jsonSafe(value[i], path));
    out = list;
  } else {
    /** @type {Record<string, unknown>} */
    const obj = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) Object.defineProperty(obj, k, { value: jsonSafe(v, path), enumerable: true, writable: true, configurable: true });
    }
    out = obj;
  }
  path.delete(value);
  return out;
}

/**
 * @param {unknown} changes
 * @returns {Array<[string, unknown, unknown]>} JSON-safe, sorted by key and then by canonical text
 */
function safeChanges(changes) {
  if (!Array.isArray(changes)) throw new ToolError(ENGINE_FAILED, 'the changes of the policy verdict are not a list', REPORT_INSTEAD);
  const out = changes.map((ch) => {
    if (!Array.isArray(ch) || ch.length !== 3 || typeof ch[0] !== 'string') {
      throw new ToolError(ENGINE_FAILED, 'a change of the policy verdict is not [key, before, after] with a text key', REPORT_INSTEAD);
    }
    return /** @type {[string, unknown, unknown]} */ ([ch[0], jsonSafe(ch[1]), jsonSafe(ch[2])]);
  });
  const keyed = out.map((ch) => ({ ch, text: canonicalStringify(ch) }));
  keyed.sort((a, b) => compareStrings(a.ch[0], b.ch[0]) || compareStrings(a.text, b.text));
  return keyed.map((k) => k.ch);
}

/**
 * The report of `check` or `judge` (schemas/report.v2.json). Every list is sorted, so the
 * report does not depend on the order of the input. A report that does not match the schema is a
 * ToolError, so serializeReport can always write what this returns.
 * @param {ReportInput} input
 * @returns {Record<string, unknown>}
 */
export function buildReport(input) {
  checkReportInput(input);
  const report = assemble(input);
  const errors = validate(report, reportSchema());
  if (errors.length > 0) {
    throw new ToolError(ENGINE_FAILED, `the report does not match schemas/report.v2.json: ${errors[0].pointer || '/'} ${errors[0].message}`, REPORT_INSTEAD);
  }
  return report;
}

/**
 * @param {ReportInput} input
 * @returns {Record<string, unknown>}
 */
function assemble(input) {
  const c = input.classification;
  const unknown = sortedUnique([...input.unknown]);
  const diagnostics = sortedUnique(input.diagnostics);
  const exit = input.exit_code ?? decide({ diagnostics, unknown, classification: c });
  const policy = input.command === 'judge' ? input.policy ?? null : null;
  return {
    schema_version: REPORT_SCHEMA_VERSION,
    command: input.command,
    tool: { version: input.version },
    head_sha: input.head_sha,
    base_sha: input.base_sha,
    model_digest: input.model_digest,
    plan: {
      mode: input.plan.mode,
      only: sortedUnique(input.plan.only),
      guardrails: sortedUnique(input.planned.map((g) => g.id)),
    },
    today: input.today,
    exit_code: exit,
    guardrails: guardrailStats(c, input.planned, unknown),
    findings: [...c.findings].sort(compareFindings).map(reportFinding),
    stale: [...c.stale]
      .sort((a, b) => compareStrings(a.guardrail, b.guardrail) || compareStrings(a.path, b.path) || compareStrings(a.subject, b.subject) || compareStrings(a.fingerprint, b.fingerprint))
      .map((s) => ({ fingerprint: s.fingerprint, guardrail: s.guardrail, path: s.path, subject: s.subject, count: s.count, found: s.found })),
    expired_exceptions: sortedUnique(c.expired.map((x) => x.id)),
    engine_versions: { ...input.engine_versions },
    diagnostics,
    policy: policy === null ? null : {
      base: policy.base,
      head: policy.head,
      merged_tree: policy.merged_tree,
      adoption: policy.adoption,
      changes: safeChanges(policy.changes),
      digest: policy.digest,
      approval: policy.approval,
    },
  };
}

/**
 * Canonical JSON: sorted keys, two-space indentation, one final newline.
 * @param {Record<string, unknown>} report
 * @returns {string}
 */
export function serializeReport(report) {
  return canonicalDocument(report);
}

/**
 * @param {string} s
 * @returns {string}
 */
function ghData(s) {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/**
 * @param {string} s
 * @returns {string}
 */
function ghProp(s) {
  return ghData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

/**
 * @param {'error' | 'warning'} level
 * @param {string} path
 * @param {number | null} line
 * @param {string} title
 * @param {string} text
 * @returns {string}
 */
function annotation(level, path, line, title, text) {
  const props = [`file=${ghProp(escapeLine(path))}`];
  if (line !== null) props.push(`line=${line}`);
  props.push(`title=${ghProp(escapeLine(title))}`);
  return `::${level} ${props.join(',')}::${ghData(text)}`;
}

/**
 * `::error` for each new finding and stale entry, `::warning` for each advisory finding.
 * @param {Pick<Classification, 'findings' | 'stale'>} classification
 * @returns {string[]} sorted
 */
export function githubAnnotations(classification) {
  /** @type {string[]} */
  const out = [];
  for (const f of classification.findings) {
    if (f.class === 'new') out.push(annotation('error', f.path, f.line, f.guardrail, formatFinding(f)));
    else if (f.class === 'advisory') out.push(annotation('warning', f.path, f.line, f.guardrail, ADVISORY_PREFIX + formatFinding(f)));
  }
  for (const s of classification.stale) out.push(annotation('error', s.path, null, STALE_CODE, formatStale(s)));
  return out.sort(compareStrings);
}

/**
 * @param {string} s
 * @returns {string}
 */
function mdCell(s) {
  return escapeLine(s).replace(/\|/g, '\\|');
}

/**
 * A Markdown step summary.
 * @param {{ exitCode: number, stats: Record<string, GuardrailStats>, lines: readonly string[] }} input
 * @returns {string}
 */
export function markdownSummary({ exitCode, stats, lines }) {
  const status = exitCode === EXIT_OK ? 'passed' : exitCode === EXIT_FINDINGS ? 'failed' : 'could not run';
  const out = [`## square² check: ${status} (exit ${exitCode})`, ''];
  const ids = Object.keys(stats).sort(compareStrings);
  if (ids.length > 0) {
    out.push('| Guardrail | State | Hits | New | Baselined | Excepted | Advisory | Unknown |', '|---|---|---:|---:|---:|---:|---:|---|');
    for (const id of ids) {
      const s = stats[id];
      out.push(`| ${mdCell(id)} | ${mdCell(s.state)} | ${s.hits} | ${s.new} | ${s.baselined} | ${s.excepted} | ${s.advisory} | ${s.unknown ? 'yes' : 'no'} |`);
    }
    out.push('');
  }
  if (lines.length > 0) out.push('```text', ...lines.map((l) => escapeLine(l).replace(/```/g, '`\u200b``')), '```', '');
  return out.join('\n').trimEnd() + '\n';
}
