import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isIsoDate } from '../base/clock.mjs';
import { ToolError, valueText } from '../base/diagnostics.mjs';
import { GitError, cleanHead, gitOutput, runGit } from '../base/git.mjs';
import { validate } from '../base/schema.mjs';
import { serializeReport } from './report.mjs';

/** @type {readonly string[]} */
const COUNTS = ['hits', 'new', 'baselined', 'excepted', 'advisory'];
const SHA = /^[0-9a-f]{40,64}$/;
const CACHE_DIR = 'square2-reports';
const CACHE_INSTEAD = 'make the git directory writable, or run check without --cache-report';

/** @type {import('../base/schema.mjs').SchemaObject | null} */
let schemaCache = null;

/** @returns {import('../base/schema.mjs').SchemaObject} */
function reportSchema() {
  schemaCache ??= /** @type {import('../base/schema.mjs').SchemaObject} */ (JSON.parse(readFileSync(new URL('../../schemas/report.v2.json', import.meta.url), 'utf8')));
  return schemaCache;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Why the counts of a guardrail do not fit the findings of the report, or null.
 * @param {Record<string, any>} guardrails
 * @param {unknown[]} findings
 * @returns {string | null}
 */
function countProblem(guardrails, findings) {
  /** @type {Map<string, Record<string, number>>} */
  const counted = new Map();
  for (const f of findings) {
    if (!isRecord(f) || typeof f.guardrail !== 'string' || !COUNTS.includes(f.class) || f.class === 'hits') return 'has a finding without a guardrail and a class';
    if (!Object.hasOwn(guardrails, f.guardrail)) return `has a finding of guardrail ${f.guardrail}, which its guardrails object does not hold`;
    const c = counted.get(f.guardrail) ?? { hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0 };
    c[f.class]++;
    c.hits++;
    counted.set(f.guardrail, c);
  }
  for (const [id, stats] of Object.entries(guardrails)) {
    const c = counted.get(id) ?? { hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0 };
    const off = COUNTS.find((k) => stats[k] !== c[k]);
    if (off !== undefined) return `counts ${stats[off]} ${off} for guardrail ${id}, but its findings hold ${c[off]}`;
  }
  return null;
}

/** The classes that a guardrail of each running state counts. */
const CLASSES_OF = Object.freeze({ observe: ['advisory'], enforce: ['new', 'baselined', 'excepted'] });

/**
 * Why the state of a guardrail does not fit its counts or the class of one of its findings, or null.
 * @param {Record<string, any>} guardrails
 * @param {unknown[]} findings
 * @returns {string | null}
 */
function stateProblem(guardrails, findings) {
  for (const [id, stats] of Object.entries(guardrails)) {
    if (stats.state !== 'observe' && stats.state !== 'enforce') return `holds guardrail ${id} in ${valueText(stats.state, { quote: false })}, which check does not run`;
    const allowed = CLASSES_OF[/** @type {'observe' | 'enforce'} */ (stats.state)];
    const off = ['new', 'baselined', 'excepted', 'advisory'].find((k) => !allowed.includes(k) && stats[k] !== 0);
    if (off !== undefined) return `counts ${stats[off]} ${off} for guardrail ${id}, which is in ${stats.state}`;
  }
  for (const f of findings) {
    if (!isRecord(f) || typeof f.guardrail !== 'string' || !Object.hasOwn(guardrails, f.guardrail)) continue;
    const state = guardrails[f.guardrail].state;
    if (!CLASSES_OF[/** @type {'observe' | 'enforce'} */ (state)].includes(f.class)) return `has a finding of class ${valueText(f.class, { quote: false })} for guardrail ${f.guardrail}, which is in ${state}`;
  }
  return null;
}

/**
 * Why a value is not the complete report of version 2 of a finished full check of `sha`, or null.
 * @param {unknown} report
 * @param {string} sha full id
 * @returns {string | null}
 */
function problemOf(report, sha) {
  if (!isRecord(report)) return 'is no JSON object';
  if (report.schema_version !== 2) return `is no report of version 2 (schema_version ${JSON.stringify(report.schema_version) ?? 'missing'})`;
  if (report.command !== 'check') return `is no report of check (command ${JSON.stringify(report.command) ?? 'missing'})`;
  if (typeof report.head_sha !== 'string' || !SHA.test(report.head_sha)) return `has no commit id of 40 to 64 hex digits in head_sha (${valueText(report.head_sha, { quote: false })})`;
  if (report.head_sha !== sha) return `reports ${valueText(report.head_sha, { quote: false })}, not ${sha}`;
  if (report.exit_code !== 0 && report.exit_code !== 1) return `is no finished check (exit_code ${valueText(report.exit_code, { quote: false })})`;
  if (!isIsoDate(report.today)) return 'has no UTC date in today';
  const guardrails = report.guardrails;
  if (!isRecord(guardrails)) return 'has no guardrails object';
  for (const [id, stats] of Object.entries(guardrails)) {
    if (!isRecord(stats) || !COUNTS.every((k) => Number.isSafeInteger(stats[k]) && stats[k] >= 0)) return `has no counts ${COUNTS.join(', ')} for guardrail ${id}`;
    if (stats.hits !== stats.new + stats.baselined + stats.excepted + stats.advisory) return `breaks hits = new + baselined + excepted + advisory for guardrail ${id}`;
  }
  const errors = validate(report, reportSchema());
  if (errors.length > 0) return `does not match schemas/report.v2.json: ${errors[0].pointer || '/'} ${errors[0].message}`;
  if (report.plan.mode !== 'all') return `is the report of a narrowed plan (mode ${valueText(report.plan.mode, { quote: false })})`;
  if (report.plan.only.length > 0) return `names id globs in plan.only (${report.plan.only.join(', ')}) for a plan of mode all`;
  if (report.diagnostics.length > 0) return `holds ${report.diagnostics.length} diagnostic(s)`;
  const ids = Object.keys(guardrails).sort();
  const planned = [...report.plan.guardrails].sort();
  if (ids.length !== planned.length || ids.some((id, i) => id !== planned[i])) return 'has planned guardrails that differ from the keys of its guardrails object';
  const unknown = ids.find((id) => guardrails[id].unknown !== false);
  if (unknown !== undefined) return `holds guardrail ${unknown}, which a check could not judge`;
  const states = stateProblem(guardrails, report.findings);
  if (states !== null) return states;
  const counts = countProblem(guardrails, report.findings);
  if (counts !== null) return counts;
  const seen = new Set();
  for (const f of report.findings) {
    const key = `${f.fingerprint} ${f.occurrence}`;
    if (seen.has(key)) return `has two findings with the fingerprint ${f.fingerprint} and the occurrence ${f.occurrence}`;
    seen.add(key);
  }
  for (const e of report.stale) {
    if (!Object.hasOwn(guardrails, e.guardrail) || guardrails[e.guardrail].state !== 'enforce') return `has a stale entry of guardrail ${e.guardrail}, which is no planned guardrail in enforce`;
    if (e.found >= e.count) return `has a stale entry of guardrail ${e.guardrail} that finds ${e.found} of ${e.count}, which is not stale`;
  }
  const failing = report.findings.some((/** @type {any} */ f) => f.class === 'new') || report.stale.length > 0;
  if (report.exit_code !== (failing ? 1 : 0)) return `has exit_code ${report.exit_code}, but its findings and stale entries give ${failing ? 1 : 0}`;
  return null;
}

/**
 * Why a text is not the complete report of version 2 of a finished full check of `sha`, or null: a
 * report of check that matches schemas/report.v2.json, names the commit (40 to 64 hex digits) in
 * `head_sha`, has the date in `today`, the plan mode all with no id glob, planned guardrails that
 * are the keys of `guardrails`, no diagnostic and no unknown guardrail, every guardrail in observe
 * (advisory only) or enforce (new, baselined and excepted only) with findings of those classes,
 * counts of every guardrail that fit its findings (hits = new + baselined + excepted + advisory),
 * no two findings with one fingerprint and occurrence, stale entries only of planned guardrails in
 * enforce with found < count, and the exit code that its content gives: 1 with a new finding or a stale entry, else 0.
 * @param {string} text
 * @param {string} sha full id
 * @returns {string | null}
 */
export function reportProblem(text, sha) {
  /** @type {unknown} */
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return 'is no complete JSON document';
  }
  return problemOf(report, sha);
}

/**
 * Write a file whole: a temporary file in the same directory, then a rename.
 * @param {string} path
 * @param {string} text
 */
function writeWhole(path, text) {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function why(err) {
  return err instanceof Error ? err.message : valueText(err, { quote: false });
}

/**
 * Make `path` a directory, or accept it when it already is one (looked at without following a
 * link); a link or anything else is S2-TOOL.
 * @param {string} path
 */
function ownDirectory(path) {
  try {
    mkdirSync(path);
    return;
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'EEXIST') throw new ToolError('S2-TOOL', `report not cached: ${why(err)}`, CACHE_INSTEAD);
  }
  /** @type {import('node:fs').Stats} */
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    throw new ToolError('S2-TOOL', `report not cached: ${why(err)}`, CACHE_INSTEAD);
  }
  if (!st.isDirectory()) throw new ToolError('S2-TOOL', `report not cached: ${path} is ${st.isSymbolicLink() ? 'a symbolic link' : 'no directory'}`, `remove ${path}, or run check without --cache-report`);
}

/**
 * Keep the report of a finished check of a clean HEAD below the git directory of the checkout,
 * `square2-reports/<sha>/square2-<sha>-<uuid>.json`, written whole. A repository without a commit,
 * a tree that is not a clean HEAD of the report, and a report that is not complete are not kept.
 * A link or anything that is no directory at `square2-reports` or at `<sha>` is S2-TOOL, and
 * nothing is written.
 * @param {string} root
 * @param {Record<string, unknown>} report
 * @returns {Promise<string | null>} the file written, or null
 */
export async function cacheReport(root, report) {
  /** @type {string | null} */
  let head;
  /** @type {string} */
  let gitDir;
  try {
    const commit = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (commit.code !== 0) return null;
    head = await cleanHead(root);
    if (head === null || report.head_sha !== head || problemOf(report, head) !== null) return null;
    gitDir = (await gitOutput(root, ['rev-parse', '--path-format=absolute', '--git-dir'])).trim();
  } catch (err) {
    if (err instanceof GitError) throw new ToolError('S2-TOOL', `report not cached: git failed: ${err.message}`, CACHE_INSTEAD);
    throw err;
  }
  const top = join(gitDir, CACHE_DIR);
  const dir = join(top, head);
  ownDirectory(top);
  ownDirectory(dir);
  const file = join(dir, `square2-${head}-${randomUUID()}.json`);
  try {
    writeWhole(file, serializeReport(report));
  } catch (err) {
    throw new ToolError('S2-TOOL', `report not cached: ${why(err)}`, CACHE_INSTEAD);
  }
  return file;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean} whether both paths exist and have one real path
 */
function sameFile(a, b) {
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

/**
 * Publish the complete reports of `sha` into a directory under their source names (`.json` added
 * when missing): each is written whole, then its source is removed. Publishing a source again
 * replaces its copy. An incomplete report is left where it is; a source that already is its target
 * stays and counts as archived; a source whose target name another source of the same call has
 * already taken stays, with a line.
 * @param {readonly string[]} files
 * @param {string} dir
 * @param {string} sha full id
 * @returns {string[]} one line for each report that was not published or whose source stays
 */
export function archiveReports(files, dir, sha) {
  /** @type {string[]} */
  const lines = [];
  /** @type {Set<string>} */
  const written = new Set();
  for (const file of files) {
    try {
      const text = readFileSync(file, 'utf8');
      const problem = reportProblem(text, sha);
      if (problem) throw new Error(`it ${problem}`);
      const target = join(dir, basename(file).replace(/(?<!\.json)$/, '.json'));
      if (sameFile(file, target)) continue;
      if (written.has(target)) throw new Error(`another source of this run has the same name ${basename(target)}`);
      mkdirSync(dir, { recursive: true });
      writeWhole(target, text);
      written.add(target);
    } catch (err) {
      lines.push(`${file} not archived: ${why(err)}`);
      continue;
    }
    try {
      rmSync(file, { force: true });
    } catch (err) {
      lines.push(`${file} archived, but it stays: ${why(err)}`);
    }
  }
  return lines;
}
