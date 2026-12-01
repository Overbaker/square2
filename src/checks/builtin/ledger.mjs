import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareStrings } from '../../base/canonical-json.mjs';
import { ToolError } from '../../base/diagnostics.mjs';
import { GitError, isAncestor, isRegularFile, listIndex } from '../../base/git.mjs';
import { isOsError } from '../../base/process.mjs';
import { validate } from '../../base/schema.mjs';
import { parseJson } from '../../model/evidence.mjs';
import { proofContext, replayProblem, requireFullHistory } from '../../model/proof.mjs';
import { gitFailure } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../../model/load.mjs').Model} Model */
/** @typedef {import('../../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {'gate' | 'human' | 'review' | 'tests'} DefectClass */

/**
 * @typedef {object} Defect
 * @property {number} id
 * @property {string} introducing
 * @property {string} fix
 * @property {DefectClass} class
 * @property {string[]} caught_by
 * @property {string} correction
 * @property {string} summary
 * @property {string} [note]
 * @property {number} line 1-based line in the ledger file
 */

/**
 * @typedef {object} Ledger
 * @property {Defect[]} defects the valid lines
 * @property {RawFinding[]} findings
 * @property {Set<string>} unproven `<defect id>:<catcher>` of every catch without valid evidence
 */

export const LEDGER_ID = 'ARCH-LEDGER';

export const LEDGER_PATH = '.square2/ledger/defects.jsonl';

export const CLASSES = /** @type {readonly DefectClass[]} */ (Object.freeze(['gate', 'tests', 'review', 'human']));

const BARE_LAYERS = Object.freeze(['tests', 'review', 'human']);

const REPLAY_DIR = '.square2/replay';

/** The longest line that is parsed. */
export const MAX_LINE = 65_536;

const UNKNOWN_PROPERTY = 'is not an allowed property';

const SCHEMA_URL = new URL('../../../schemas/ledger-line.v1.json', import.meta.url);

const LINE_SCHEMA = JSON.parse(readFileSync(SCHEMA_URL, 'utf8'));

const REQUIRED = /** @type {string[]} */ (LINE_SCHEMA.required);

/**
 * @param {string} guardrail
 * @returns {string} the tracked replay report of a gate guardrail
 */
export function replayPath(guardrail) {
  return `${REPLAY_DIR}/${guardrail}.json`;
}

/**
 * @param {number} line
 * @param {string} subject
 * @param {string} message
 * @param {string} instead
 * @returns {RawFinding}
 */
function finding(line, subject, message, instead) {
  return { guardrail: LEDGER_ID, path: LEDGER_PATH, line, subject, message, instead };
}

/**
 * @template T
 * @param {() => Promise<T>} work
 * @param {(line: string) => void} notice
 * @param {string} root
 * @returns {Promise<T>}
 */
async function gitStep(work, notice, root) {
  try {
    return await work();
  } catch (err) {
    if (err instanceof GitError) throw gitFailure(err, 'checking the ledger', 'make sure git works in this repository and run again', notice, [root]);
    throw err;
  }
}

const VISIBLE_ESCAPE = /[\u007f-\u009f\u2028\u2029]/g;

/**
 * @param {string} pointer
 * @returns {string} the pointer as it is; or, when it holds a control character or is longer than
 * 80 characters, its first 80 characters (never half of a surrogate pair) written as JSON, with
 * U+007F to U+009F, U+2028 and U+2029 escaped too
 */
export function shownPointer(pointer) {
  if (!/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(pointer) && pointer.length <= 80) return pointer;
  let cut = pointer.slice(0, 80);
  if (cut.length === 80 && /[\ud800-\udbff]/.test(cut.slice(-1))) cut = cut.slice(0, 79);
  return JSON.stringify(cut).replace(VISIBLE_ESCAPE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * The findings of the schema errors of one line; the unknown properties of the line are one finding.
 * @param {number} line
 * @param {string} prefix `defect <id>: ` or empty
 * @param {readonly import('../../base/schema.mjs').SchemaError[]} errors
 * @returns {RawFinding[]}
 */
function schemaFindings(line, prefix, errors) {
  const instead = 'fix the line so that it matches schemas/ledger-line.v1.json';
  /** @type {RawFinding[]} */
  const out = [];
  const unknown = errors.filter((e) => e.message === UNKNOWN_PROPERTY).map((e) => e.pointer).sort(compareStrings);
  let unknownDone = false;
  for (const e of errors) {
    const pointer = shownPointer(e.pointer || '/');
    if (e.message === UNKNOWN_PROPERTY) {
      if (unknownDone) continue;
      unknownDone = true;
      const shown = unknown.slice(0, 3).map((p) => shownPointer(p || '/'));
      const more = unknown.length - shown.length;
      const message = unknown.length === 1 ? `${pointer} ${UNKNOWN_PROPERTY}` : `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''} are not allowed properties`;
      out.push(finding(line, `${prefix}ledger line has an unknown property`, message, instead));
      continue;
    }
    const message = `${pointer} ${e.message}`;
    const lacks = REQUIRED.find((key) => e.message === `lacks required property "${key}"`);
    if (lacks !== undefined) out.push(finding(line, `${prefix}ledger line lacks the property ${lacks}`, message, instead));
    else out.push(finding(line, `${prefix}ledger line does not match the schema at ${pointer}`, message, instead));
  }
  return out;
}

/**
 * The lines of the ledger that match the schema with unique ids, and a finding for every other line.
 * @param {string} root
 * @returns {{ defects: Defect[], findings: RawFinding[] }}
 */
export function readLedger(root) {
  /** @type {Defect[]} */
  const defects = [];
  /** @type {RawFinding[]} */
  const findings = [];
  const abs = join(root, LEDGER_PATH);
  try {
    lstatSync(abs);
  } catch (err) {
    if (!isOsError(err)) throw err;
    const code = err.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { defects, findings: [{ guardrail: LEDGER_ID, path: LEDGER_PATH, subject: 'ledger file is missing', message: 'does not exist', instead: 'create it with one JSON object per line' }] };
    throw new ToolError('S2-TOOL', `cannot look at ${LEDGER_PATH} (${code})`, 'make the ledger directory readable');
  }
  if (!isRegularFile(abs, root)) {
    return { defects, findings: [{ guardrail: LEDGER_ID, path: LEDGER_PATH, subject: 'ledger file is no regular file', message: 'is no regular file inside the repository (a symbolic link, a directory, or a path below a symbolic link)', instead: 'make the ledger a regular file, with no symbolic link on its path' }] };
  }
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (err) {
    if (!isOsError(err)) throw err;
    const code = err.code;
    throw new ToolError('S2-TOOL', `cannot read ${LEDGER_PATH} (${code})`, 'make the ledger a readable regular file');
  }
  /** @type {Map<number, number>} */
  const ids = new Map();
  const lines = text.split('\n');
  if (text === '' || text.endsWith('\n')) lines.pop();
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === '') {
      findings.push(finding(line, 'blank line', 'is blank', 'remove the blank line; every line is one defect'));
      return;
    }
    if (raw.length > MAX_LINE) {
      findings.push(finding(line, 'ledger line is too long', `is longer than ${MAX_LINE} UTF-16 code units`, 'keep every line of the ledger short; move long text out of the ledger'));
      return;
    }
    const parsed = parseJson(raw);
    if (parsed.error) {
      findings.push(finding(line, 'line is not valid JSON', `is not valid JSON: ${parsed.error.message}`, 'write one JSON object per line'));
      return;
    }
    const errors = validate(parsed.doc, LINE_SCHEMA);
    if (errors.length > 0) {
      const id = /** @type {any} */ (parsed.doc)?.id;
      const prefix = Number.isSafeInteger(id) && id > 0 ? `defect ${id}: ` : '';
      findings.push(...schemaFindings(line, prefix, errors));
      return;
    }
    const defect = /** @type {Defect} */ (parsed.doc);
    const first = ids.get(defect.id);
    if (first !== undefined) {
      findings.push(finding(line, `defect ${defect.id} repeats an id`, `repeats defect id ${defect.id} of line ${first}`, 'give every defect its own id'));
      return;
    }
    ids.set(defect.id, line);
    defects.push({ ...defect, line });
  });
  return { defects, findings };
}

/**
 * The layer each catcher stands for: every guardrail by its layer (kind engine and builtin count as
 * gate), and the bare layers tests, review and human.
 * @param {ReadonlyArray<Pick<Guardrail, 'id' | 'layer' | 'kind'>>} guardrails
 * @returns {Map<string, string>}
 */
export function catcherLayers(guardrails) {
  /** @type {Map<string, string>} */
  const map = new Map(guardrails.map((g) => [g.id, g.kind === 'engine' || g.kind === 'builtin' ? 'gate' : g.layer]));
  for (const layer of BARE_LAYERS) if (!map.has(layer)) map.set(layer, layer);
  return map;
}

/**
 * The tracked replay reports of a guardrail: `.square2/replay/<id>.json` and every `.json` file
 * directly below `.square2/replay/<id>/`, sorted.
 * @param {import('../../model/proof.mjs').ProofContext} ctx
 * @param {string} guardrail
 * @returns {string[]}
 */
export function replayReports(ctx, guardrail) {
  const first = replayPath(guardrail);
  const dir = `${REPLAY_DIR}/${guardrail}/`;
  const below = [...ctx.index.keys()].filter((p) => p.startsWith(dir) && p.endsWith('.json') && !p.slice(dir.length).includes('/')).sort(compareStrings);
  return [...(ctx.index.has(first) ? [first] : []), ...below];
}

/**
 * Why no replay report of the guardrail shows it firing on `commit` and silent on its first
 * parent, or null.
 * @param {import('../../model/proof.mjs').ProofContext} ctx
 * @param {string} guardrail
 * @param {string} commit full id
 * @returns {Promise<string | null>}
 */
async function catchProblem(ctx, guardrail, commit) {
  const reports = replayReports(ctx, guardrail);
  if (reports.length === 0) return `replay names ${replayPath(guardrail)}, which is not tracked`;
  /** @type {string | null} */
  let other = null;
  /** @type {string | null} */
  let first = null;
  for (const path of reports) {
    const problem = await replayProblem(ctx, guardrail, path, commit);
    if (problem === null) return null;
    first ??= problem;
    if (other === null && !problem.startsWith(`replay ${path} replays another commit than `)) other = problem;
  }
  return other ?? `${first}; none of the ${reports.length} replay reports of ${guardrail} replays ${commit.slice(0, 12)}`;
}

/**
 * Commits resolve in the history of HEAD, the fix descends from the introducing commit, catchers
 * are guardrails of a detecting layer or bare layers, and every catch of a gate guardrail is backed
 * by one of its tracked replay reports. The caller has made sure the history is complete.
 * @param {import('../../model/proof.mjs').ProofContext} ctx
 * @param {readonly Defect[]} defects
 * @param {readonly Guardrail[]} guardrails
 * @param {(line: string) => void} notice gets the lines that a failed git command printed
 * @returns {Promise<{ findings: RawFinding[], unproven: Set<string> }>}
 */
export async function checkDefects(ctx, defects, guardrails, notice) {
  return gitStep(() => judgeDefects(ctx, defects, guardrails), notice, ctx.root);
}

/**
 * @param {import('../../model/proof.mjs').ProofContext} ctx
 * @param {readonly Defect[]} defects
 * @param {readonly Guardrail[]} guardrails
 * @returns {Promise<{ findings: RawFinding[], unproven: Set<string> }>}
 */
async function judgeDefects(ctx, defects, guardrails) {
  /** @type {RawFinding[]} */
  const out = [];
  /** @type {Set<string>} */
  const unproven = new Set();
  const layerOf = catcherLayers(guardrails);
  const known = new Set(guardrails.map((g) => g.id));
  for (const d of defects) {
    const intro = await ctx.resolveCommit(d.introducing);
    const fix = await ctx.resolveCommit(d.fix);
    if (!intro) out.push(finding(d.line, `defect ${d.id}: introducing commit does not resolve`, `defect ${d.id}: introducing commit ${d.introducing} does not resolve in the history of HEAD`, 'name an ancestor of HEAD'));
    if (!fix) out.push(finding(d.line, `defect ${d.id}: fix commit does not resolve`, `defect ${d.id}: fix commit ${d.fix} does not resolve in the history of HEAD`, 'name an ancestor of HEAD'));
    if (intro && fix && (intro === fix || !(await isAncestor(ctx.root, intro, fix)))) {
      out.push(finding(d.line, `defect ${d.id}: fix does not descend from the introducing commit`, `defect ${d.id}: fix ${d.fix} does not descend from introducing ${d.introducing}`, 'check the two commits; the fix must come after the commit that introduced the defect'));
    }
    for (const c of d.caught_by) {
      const layer = layerOf.get(c);
      if (layer === undefined || !CLASSES.includes(/** @type {DefectClass} */ (layer))) {
        out.push(layer === undefined
          ? finding(d.line, `defect ${d.id}: caught_by ${c} is unknown`, `defect ${d.id}: caught_by ${c} is no guardrail and no layer (tests, review, human)`, 'name a guardrail id or a layer')
          : finding(d.line, `defect ${d.id}: caught_by ${c} detects nothing`, `defect ${d.id}: caught_by ${c} is a guardrail of layer ${layer}, which detects nothing`, 'name the guardrail or layer that detected the defect, or remove the claim'));
        unproven.add(`${d.id}:${c}`);
        continue;
      }
      if (!known.has(c) || layer !== 'gate') continue;
      const problem = intro ? await catchProblem(ctx, c, intro) : 'the introducing commit does not resolve';
      if (problem) {
        unproven.add(`${d.id}:${c}`);
        out.push(finding(d.line, `defect ${d.id}: caught_by ${c} has no replay evidence`, `defect ${d.id}: caught_by ${c} has no replay evidence (${problem})`, `record a replay of ${c} on ${d.introducing} in ${replayPath(c)} or below ${REPLAY_DIR}/${c}/, or remove the claim`));
      }
    }
  }
  return { findings: out, unproven };
}

/**
 * The defects of the ledger, the findings of its lines and commits, and the catches without valid
 * evidence. A shallow clone is `[S2-HISTORY]` when there is a defect to judge.
 * @param {string} root
 * @param {Model} model
 * @param {(line: string) => void} notice gets the lines that a failed git command printed
 * @returns {Promise<Ledger>}
 */
export async function validateLedger(root, model, notice) {
  const { defects, findings } = readLedger(root);
  if (defects.length === 0) return { defects, findings, unproven: new Set() };
  await gitStep(() => requireFullHistory(root), notice, root);
  const index = await gitStep(() => listIndex(root), notice, root);
  const ctx = proofContext(root, { index, anchors: /** @type {string[]} */ (model.policy.anchors ?? []) });
  const checked = await checkDefects(ctx, defects, model.guardrails, notice);
  return { defects, findings: [...findings, ...checked.findings], unproven: checked.unproven };
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'ledger',
  fixtures: false,
  async check(ctx) {
    if (!ctx.guardrails.some((g) => g.id === LEDGER_ID)) return { findings: [], version: 'builtin', unknown: [] };
    const { findings } = await validateLedger(ctx.root, ctx.model, ctx.notice);
    return { findings, version: 'builtin', unknown: [] };
  },
};
