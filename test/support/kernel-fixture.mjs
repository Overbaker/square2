import { readFileSync } from 'node:fs';
import { validate } from '../../src/base/schema.mjs';
import { classify } from '../../src/kernel/classify.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { buildReport, decide } from '../../src/kernel/report.mjs';

export const TODAY = '2026-11-30';
export const DIGEST = '0'.repeat(64);

/** @type {Record<string, any>} */
export const REPORT_SCHEMA = JSON.parse(readFileSync(new URL('../../schemas/report.v2.json', import.meta.url), 'utf8'));

/**
 * @param {string} id
 * @param {string} [state]
 * @param {string} [instead]
 * @returns {{ id: string, state: string, instead: string }}
 */
export function guardrail(id, state = 'enforce', instead = `fix ${id}`) {
  return { id, state, instead };
}

/**
 * @param {Record<string, any>} fields
 * @returns {import('../../src/model/evidence.mjs').Exception}
 */
export function exception(fields) {
  return /** @type {any} */ ({
    id: 'E-0001',
    guardrail: 'S2-DEP-VENDOR',
    scope: 'apps/legacy/**',
    reason: 'migration in progress',
    owner: 'team-core',
    adr: 'ADR-12',
    created_at: '2026-11-01',
    expires_at: '2026-12-01',
    ...fields,
  });
}

/**
 * @param {string} id
 * @returns {import('../../src/model/evidence.mjs').Approval}
 */
export function approval(id) {
  return { id, approver: 'approver-one', date: TODAY, reason: 'introduction', adr: 'ADR-1' };
}

/**
 * @param {ReadonlyArray<{ fingerprint: string, guardrail: string, path: string, subject: string }>} findings
 * @returns {import('../../src/model/evidence.mjs').Baseline} one count for each finding
 */
export function baselineOf(findings) {
  /** @type {Map<string, import('../../src/model/evidence.mjs').BaselineEntry>} */
  const map = new Map();
  for (const f of findings) {
    const e = map.get(f.fingerprint);
    if (e) e.count++;
    else map.set(f.fingerprint, { fingerprint: f.fingerprint, guardrail: f.guardrail, path: f.path, subject: f.subject, count: 1 });
  }
  return { schema_version: 2, entries: [...map.values()].sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0)) };
}

/**
 * @typedef {object} RunInput
 * @property {import('../../src/kernel/finding.mjs').RawFinding[]} raw
 * @property {Array<{ id: string, state: string, instead?: string }>} guardrails
 * @property {import('../../src/model/evidence.mjs').Baseline} [baseline]
 * @property {import('../../src/model/evidence.mjs').Exception[]} [exceptions]
 * @property {string} [today]
 * @property {string[]} [planned] default: every guardrail in observe or enforce
 * @property {string[]} [judged] default: the planned guardrails that are not unknown
 * @property {boolean} [complete] default: true
 * @property {string[]} [diagnostics]
 * @property {string[]} [unknown]
 */

/**
 * Finalize, classify and decide, as the pipeline does after RUN.
 * @param {RunInput} input
 */
export function run(input) {
  const findings = finalizeFindings(input.raw, input.guardrails);
  const planned = input.planned ?? input.guardrails.filter((g) => g.state === 'observe' || g.state === 'enforce').map((g) => g.id);
  const classification = classify({
    findings,
    guardrails: input.guardrails,
    baseline: input.baseline ?? { schema_version: 2, entries: [] },
    exceptions: input.exceptions ?? [],
    today: input.today ?? TODAY,
    planned,
    judged: input.judged ?? planned.filter((id) => !(input.unknown ?? []).includes(id)),
    complete: input.complete ?? true,
  });
  const exit = decide({ diagnostics: input.diagnostics ?? [], unknown: input.unknown ?? [], classification });
  return { findings, classification, exit };
}

/**
 * @param {ReturnType<typeof run>['classification']} classification
 * @param {Array<{ id: string, state: string }>} planned
 * @param {Partial<import('../../src/kernel/report.mjs').ReportInput>} [extra]
 */
export function reportOf(classification, planned, extra = {}) {
  return buildReport({
    command: 'check',
    version: '0.2.0',
    head_sha: 'f'.repeat(40),
    base_sha: null,
    model_digest: DIGEST,
    plan: { mode: 'all', only: [] },
    planned,
    unknown: [],
    today: TODAY,
    classification,
    engine_versions: { pattern: '0.2.0' },
    diagnostics: [],
    policy: null,
    ...extra,
  });
}

/**
 * @param {unknown} report
 * @returns {string[]} the schema errors of the report
 */
export function reportErrors(report) {
  return validate(report, REPORT_SCHEMA).map((e) => `${e.pointer || '/'} ${e.message}`);
}

/**
 * Deterministic shuffle driven by generated keys.
 * @template T
 * @param {readonly T[]} items
 * @param {readonly number[]} keys
 * @returns {T[]}
 */
export function permute(items, keys) {
  return items
    .map((v, i) => ({ v, k: keys[i % Math.max(1, keys.length)] ?? 0, i }))
    .sort((a, b) => a.k - b.k || b.i - a.i)
    .map((p) => p.v);
}
