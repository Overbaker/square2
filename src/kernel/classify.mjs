import { compareStrings } from '../base/canonical-json.mjs';
import { ClockError, epochDay } from '../base/clock.mjs';
import { ToolError, valueText } from '../base/diagnostics.mjs';
import { GlobError, matchGlob } from '../base/glob.mjs';
import { splitByExpiry } from '../model/evidence.mjs';
import { compareFindings } from './finding.mjs';

/** @typedef {import('./finding.mjs').FinalFinding} FinalFinding */
/** @typedef {import('./finding.mjs').Finding} Finding */
/** @typedef {import('../model/evidence.mjs').Baseline} Baseline */
/** @typedef {import('../model/evidence.mjs').BaselineEntry} BaselineEntry */
/** @typedef {import('../model/evidence.mjs').Exception} Exception */
/** @typedef {import('../model/evidence.mjs').Approval} Approval */

/**
 * A baseline entry that lists more than the tree has.
 * @typedef {object} StaleEntry
 * @property {string} fingerprint
 * @property {string} guardrail
 * @property {string} path
 * @property {string} subject
 * @property {number} count what the baseline lists
 * @property {number} found how many findings the entry covers
 */

/**
 * @typedef {object} Classification
 * @property {Finding[]} findings every finding with its class, sorted by compareFindings
 * @property {StaleEntry[]} stale sorted by guardrail, path, subject and fingerprint
 * @property {Exception[]} expired sorted by id
 */

/**
 * @typedef {object} ClassifyInput
 * @property {readonly FinalFinding[]} findings
 * @property {ReadonlyArray<{ id: string, state: string }>} guardrails every guardrail of the model
 * @property {Baseline} baseline
 * @property {readonly Exception[]} exceptions
 * @property {string} today YYYY-MM-DD
 * @property {Iterable<string>} judged ids of the planned guardrails that a check judged in this run
 * @property {Iterable<string>} planned ids of the guardrails in observe or enforce that this run planned
 * @property {boolean} complete whether the whole plan ran
 */

const ENGINE_FAILED = 'S2-ENGINE-FAILED';
const NOT_RUNNING_INSTEAD = 'report findings only for guardrails in observe or enforce';
const CLASSIFY_INSTEAD = 'give classify the model guardrails, the evidence that the model layer loaded and today as YYYY-MM-DD';
const BASELINE_INSTEAD = 'load the baseline through the model layer, which refuses it';

/**
 * @param {Exception} exception
 * @param {FinalFinding} finding
 * @returns {boolean}
 */
export function exceptionCovers(exception, finding) {
  if (exception.guardrail !== finding.guardrail) return false;
  if (exception.fingerprint !== undefined && exception.fingerprint !== finding.fingerprint) return false;
  return matchGlob(finding.path, exception.scope);
}

/**
 * @param {StaleEntry} a
 * @param {StaleEntry} b
 * @returns {number}
 */
function compareStale(a, b) {
  return compareStrings(a.guardrail, b.guardrail) || compareStrings(a.path, b.path) || compareStrings(a.subject, b.subject) || compareStrings(a.fingerprint, b.fingerprint);
}

/**
 * @param {string} message
 * @param {unknown} [cause]
 * @returns {ToolError}
 */
function wrongInput(message, cause) {
  const err = new ToolError(ENGINE_FAILED, message, CLASSIFY_INSTEAD);
  if (cause !== undefined) err.cause = cause;
  return err;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} date
 * @param {string} what
 */
function checkDate(date, what) {
  if (typeof date !== 'string') throw wrongInput(`${what} is not a date (YYYY-MM-DD): ${valueText(date)}`);
  try {
    epochDay(date);
  } catch (err) {
    if (err instanceof ClockError) throw wrongInput(`${what} is not a date (YYYY-MM-DD): ${valueText(date)}`, err);
    throw err;
  }
}

/**
 * @param {unknown} ids
 * @param {string} name
 * @returns {Set<string>}
 */
function idSet(ids, name) {
  if (!(Array.isArray(ids) || ids instanceof Set)) throw wrongInput(`${name} is not a list or set of guardrail ids`);
  /** @type {Set<string>} */
  const out = new Set();
  for (const id of ids) {
    if (typeof id !== 'string') throw wrongInput(`${name} holds ${valueText(id)}, which is no guardrail id`);
    out.add(id);
  }
  return out;
}

/**
 * Check the input of classify and give the planned and judged ids as sets.
 * @param {ClassifyInput} input
 * @returns {Omit<ClassifyInput, 'judged' | 'planned'> & { judged: Set<string>, planned: Set<string> }}
 */
function checkedInput(input) {
  if (!isRecord(input)) throw wrongInput('classify needs an object');
  const { findings, guardrails, baseline, exceptions, today, complete } = input;
  checkDate(today, 'today');
  if (typeof complete !== 'boolean') throw wrongInput('complete is not true or false');
  if (!Array.isArray(guardrails)) throw wrongInput('guardrails is not a list');
  /** @type {Map<string, string>} */
  const stateOf = new Map();
  guardrails.forEach((g, i) => {
    if (!isRecord(g) || typeof g.id !== 'string' || typeof g.state !== 'string') throw wrongInput(`guardrail ${i} is no record with a text id and state`);
    if (stateOf.has(g.id)) throw wrongInput(`the guardrail ${g.id} stands twice`);
    stateOf.set(g.id, g.state);
  });
  const planned = idSet(input.planned, 'planned');
  const judged = idSet(input.judged, 'judged');
  for (const id of planned) {
    const state = stateOf.get(id);
    if (state !== 'observe' && state !== 'enforce') {
      throw wrongInput(`planned names the guardrail ${id}, which is ${state === undefined ? 'not in the model' : `in ${state}`}; only guardrails in observe or enforce run`);
    }
  }
  for (const id of judged) if (!planned.has(id)) throw wrongInput(`judged names the guardrail ${id}, which is not planned`);
  if (!isRecord(baseline) || !Array.isArray(baseline.entries)) throw wrongInput('baseline has no list of entries');
  baseline.entries.forEach((e, i) => {
    if (!isRecord(e) || typeof e.fingerprint !== 'string' || typeof e.guardrail !== 'string' || typeof e.path !== 'string' || typeof e.subject !== 'string') {
      throw wrongInput(`baseline entry ${i} is no record with a text fingerprint, guardrail, path and subject`);
    }
  });
  if (!Array.isArray(exceptions)) throw wrongInput('exceptions is not a list');
  exceptions.forEach((x, i) => {
    if (!isRecord(x) || typeof x.id !== 'string') throw wrongInput(`exception ${i} is no record with a text id`);
    const at = `exception ${x.id}`;
    if (typeof x.guardrail !== 'string') throw wrongInput(`${at} has no text guardrail`);
    if (typeof x.scope !== 'string') throw wrongInput(`${at} has no text scope`);
    try {
      matchGlob('.', x.scope);
    } catch (err) {
      if (err instanceof GlobError) throw wrongInput(`${at} has the scope ${JSON.stringify(x.scope)}, which is no glob: ${err.message}`, err);
      throw err;
    }
    if (x.fingerprint !== undefined && typeof x.fingerprint !== 'string') throw wrongInput(`${at} has a fingerprint that is no text`);
    checkDate(x.created_at, `${at} created_at`);
    checkDate(x.expires_at, `${at} expires_at`);
  });
  if (!Array.isArray(findings)) throw wrongInput('findings is not a list');
  findings.forEach((f, i) => {
    if (!isRecord(f) || typeof f.guardrail !== 'string' || typeof f.path !== 'string' || typeof f.subject !== 'string' || typeof f.fingerprint !== 'string' || !Number.isSafeInteger(f.occurrence)) {
      throw wrongInput(`finding ${i} is no finalized finding (text guardrail, path, subject and fingerprint, whole occurrence)`);
    }
  });
  return /** @type {any} */ ({ findings, guardrails, baseline, exceptions, today, complete, judged, planned });
}

/**
 * @param {Exception} exception
 * @param {FinalFinding} finding
 * @returns {boolean}
 */
function covers(exception, finding) {
  try {
    return exceptionCovers(exception, finding);
  } catch (err) {
    if (err instanceof GlobError) throw wrongInput(`exception ${exception.id} cannot match ${finding.path}: ${err.message}`, err);
    throw err;
  }
}

/**
 * Give every finding its class. A finding of a guardrail in observe is advisory and uses up no
 * baseline count and no exception. A finding of a guardrail in enforce is baselined while its
 * fingerprint has baseline count left (occurrences in order), else excepted when a live
 * exception covers it, else new. An expired exception covers nothing.
 * @param {ClassifyInput} input
 * @returns {Classification}
 */
export function classify(input) {
  const { findings, guardrails, baseline, exceptions, today, judged, planned, complete } = checkedInput(input);
  /** @type {Map<string, string>} */
  const stateOf = new Map(guardrails.map((g) => [g.id, g.state]));
  const merged = mergeEntries(baseline.entries);
  const { live, expired } = splitByExpiry([...exceptions], today);
  live.sort((a, b) => compareStrings(a.id, b.id));
  expired.sort((a, b) => compareStrings(a.id, b.id));
  const counts = new Map(merged.map((e) => [e.fingerprint, e.count]));
  /** @type {Map<string, number>} */
  const used = new Map();
  const ordered = [...findings].sort((a, b) => compareStrings(a.fingerprint, b.fingerprint) || a.occurrence - b.occurrence || compareFindings(a, b));
  /** @type {Finding[]} */
  const out = [];
  for (const f of ordered) {
    const state = stateOf.get(f.guardrail);
    if (state === 'observe') {
      out.push({ ...f, class: 'advisory' });
      continue;
    }
    if (state !== 'enforce') {
      throw new ToolError(ENGINE_FAILED, `a finding names the guardrail ${f.guardrail}, which is ${state === undefined ? 'not in the model' : `in ${state}`}`, NOT_RUNNING_INSTEAD);
    }
    const n = used.get(f.fingerprint) ?? 0;
    if (n < (counts.get(f.fingerprint) ?? 0)) {
      used.set(f.fingerprint, n + 1);
      out.push({ ...f, class: 'baselined' });
      continue;
    }
    const hit = live.find((x) => covers(x, f));
    out.push(hit ? { ...f, class: 'excepted', exception: hit.id } : { ...f, class: 'new' });
  }
  /** @type {StaleEntry[]} */
  const stale = [];
  for (const e of merged) {
    let found;
    if (judged.has(e.guardrail)) found = Math.min(e.count, used.get(e.fingerprint) ?? 0);
    else if (complete && !planned.has(e.guardrail)) found = 0;
    else continue;
    if (e.count > found) stale.push({ fingerprint: e.fingerprint, guardrail: e.guardrail, path: e.path, subject: e.subject, count: e.count, found });
  }
  return { findings: out.sort(compareFindings), stale: stale.sort(compareStale), expired };
}

/**
 * @param {{ guardrail: unknown, path: unknown, subject: unknown }} e
 * @returns {string}
 */
function describe(e) {
  /** @param {unknown} v */
  const part = (v) => valueText(v, { quote: false });
  return `${part(e.guardrail)} ${part(e.path)} (${part(e.subject)})`;
}

/**
 * Merge entries with one fingerprint into one entry whose count is the sum. Every count is a safe
 * whole number of 1 or more, and entries with one fingerprint agree in guardrail, path and subject.
 * @param {readonly BaselineEntry[]} entries
 * @returns {BaselineEntry[]} new entries, one per fingerprint, sorted by fingerprint
 */
export function mergeEntries(entries) {
  /** @type {Map<string, BaselineEntry>} */
  const map = new Map();
  for (const e of entries) {
    if (!Number.isSafeInteger(e.count) || e.count < 1) {
      throw new ToolError(ENGINE_FAILED, `the baseline entry ${describe(e)} has the count ${valueText(e.count)}, which is no whole number of 1 or more`, BASELINE_INSTEAD);
    }
    const prev = map.get(e.fingerprint);
    if (!prev) {
      map.set(e.fingerprint, { fingerprint: e.fingerprint, guardrail: e.guardrail, path: e.path, subject: e.subject, count: e.count });
      continue;
    }
    if (prev.guardrail !== e.guardrail || prev.path !== e.path || prev.subject !== e.subject) {
      throw new ToolError(ENGINE_FAILED, `the baseline lists the fingerprint ${valueText(e.fingerprint, { quote: false })} for ${describe(prev)} and for ${describe(e)}`, BASELINE_INSTEAD);
    }
    const sum = prev.count + e.count;
    if (!Number.isSafeInteger(sum)) throw new ToolError(ENGINE_FAILED, `the counts of ${describe(e)} add up past the safe integer range`, BASELINE_INSTEAD);
    prev.count = sum;
  }
  return [...map.values()].sort((a, b) => compareStrings(a.fingerprint, b.fingerprint));
}

/**
 * Lower every stale entry to the count the tree has; an entry with 0 goes. Nothing is added.
 * @param {Baseline} baseline
 * @param {Pick<Classification, 'stale'>} classification
 * @returns {Baseline} a sub-multiset of the baseline
 */
export function shrink(baseline, classification) {
  /** @type {Map<string, number>} */
  const found = new Map(classification.stale.map((s) => [s.fingerprint, s.found]));
  const entries = mergeEntries(baseline.entries)
    .map((e) => {
      const f = found.get(e.fingerprint);
      return { ...e, count: f === undefined ? e.count : Math.min(e.count, f) };
    })
    .filter((e) => e.count > 0);
  return { schema_version: 2, entries };
}

/**
 * Add one count for each finding of class new. Needs the id of a record of approvals.
 * @param {Baseline} baseline
 * @param {Pick<Classification, 'findings'>} classification
 * @param {{ approval?: string | null, approvals: readonly Approval[] }} opts
 * @returns {{ baseline: Baseline, problem: string | null }} with a problem the baseline is the one given
 */
export function grow(baseline, classification, { approval, approvals }) {
  if (typeof approval !== 'string' || approval.trim() === '') {
    return { baseline, problem: 'baseline grow needs --approval <id> of a record in .square2/approvals.json' };
  }
  if (!approvals.some((a) => a.id === approval)) {
    return { baseline, problem: `.square2/approvals.json has no record ${JSON.stringify(approval)}` };
  }
  const merged = mergeEntries(baseline.entries);
  /** @type {Map<string, BaselineEntry>} */
  const byPrint = new Map(merged.map((e) => [e.fingerprint, e]));
  for (const f of classification.findings) {
    if (f.class !== 'new') continue;
    const e = byPrint.get(f.fingerprint);
    if (!e) {
      byPrint.set(f.fingerprint, { fingerprint: f.fingerprint, guardrail: f.guardrail, path: f.path, subject: f.subject, count: 1 });
      continue;
    }
    if (e.guardrail !== f.guardrail || e.path !== f.path || e.subject !== f.subject) {
      throw new ToolError(ENGINE_FAILED, `the baseline lists the fingerprint ${valueText(f.fingerprint, { quote: false })} for ${describe(e)}, the finding is ${describe(f)}`, BASELINE_INSTEAD);
    }
    if (!Number.isSafeInteger(e.count + 1)) {
      return { baseline, problem: `the count of ${describe(e)} would leave the safe integer range` };
    }
    e.count += 1;
  }
  return { baseline: { schema_version: 2, entries: [...byPrint.values()].sort((a, b) => compareStrings(a.fingerprint, b.fingerprint)) }, problem: null };
}

/**
 * The text of `.square2/baseline.json`: two-space JSON, one final newline, entries sorted by
 * fingerprint, one entry per fingerprint.
 * @param {Baseline} baseline
 * @returns {string}
 */
export function baselineText(baseline) {
  const entries = mergeEntries(baseline.entries);
  const doc = {
    schema_version: 2,
    entries: entries.map((e) => ({ fingerprint: e.fingerprint, guardrail: e.guardrail, path: e.path, subject: e.subject, count: e.count })),
  };
  return `${JSON.stringify(doc, null, 2)}\n`;
}
