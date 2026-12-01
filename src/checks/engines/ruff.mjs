import { isAbsolute, join, resolve } from 'node:path';
import { ToolError } from '../../base/diagnostics.mjs';
import { absoluteContext, absoluteTargets, engineFailed, engineMissing, excludesOf, noticeProgram, optionsOf, relativeToRoot, ruleSelector, start, toolVersion } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').Guardrail} Guardrail */
/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../index.mjs').CheckContext} CheckContext */
/** @typedef {import('../index.mjs').CheckTarget} CheckTarget */
/** @typedef {import('../index.mjs').CheckResult} CheckResult */

const PY = /\.(?:py|pyi)$/;
const SYNTAX_CODES = ['invalid-syntax', 'E999'];
const READ_ERROR = 'E902';
const LINT_FAILED = /^warning: Failed to lint (.+?): (.*)$/;
const READ_INSTEAD = 'make the file readable as UTF-8 text, or exclude it from the scope of the guardrail; the notices show the message of ruff';
const BATCH = 400;
const NOT_JSON = 'ruff did not print JSON';
const NOT_JSON_INSTEAD = 'run `ruff check --output-format json <file>` and fix the reported error';

/**
 * @param {unknown} v
 * @returns {string[]}
 */
function list(v) {
  if (typeof v === 'string') return v.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (Array.isArray(v)) return v.filter((s) => typeof s === 'string');
  return [];
}

/**
 * Does a ruff selector cover a code? `ALL` covers everything; otherwise the
 * letter family must be identical and the code's digits must start with the
 * selector's digits (`E5` covers `E501`; `B` covers `B006` but not `BLE001`).
 * @param {string} selector
 * @param {string} code
 * @returns {boolean}
 */
export function selectorCovers(selector, code) {
  if (selector === 'ALL') return true;
  const s = /^([A-Z]+)(\d*)$/.exec(selector);
  const c = /^([A-Z]+)(\d+)$/.exec(code);
  if (!s || !c) return selector === code;
  return s[1] === c[1] && c[2].startsWith(s[2]);
}

/**
 * The effective ruff selection of a guardrail: `select` (null = ruff's default
 * selection), `ignore`, and extra arguments.
 * @param {{ check?: Guardrail['check'] }} guardrail
 * @returns {{ select: string[] | null, ignore: string[], args: string[] }}
 */
export function selection(guardrail) {
  const options = optionsOf(/** @type {Guardrail} */ (guardrail));
  const select = list(options.select);
  return { select: select.length > 0 ? [...new Set(select)].sort() : null, ignore: [...new Set(list(options.ignore))].sort(), args: list(options.args) };
}

/**
 * Map `ruff check --output-format json` output to raw findings of one guardrail.
 * @param {string} root
 * @param {string} stdout
 * @param {Guardrail} guardrail
 * @param {string[]} excludes
 * @returns {RawFinding[]}
 */
export function mapRuffOutput(root, stdout, guardrail, excludes) {
  let doc;
  try {
    doc = JSON.parse(stdout);
  } catch {
    throw engineFailed(NOT_JSON, NOT_JSON_INSTEAD);
  }
  return mapDiagnostics(root, readDiagnostics(doc, (fn) => relativeToRoot(root, fn)), guardrail, excludes);
}

/**
 * Check every diagnostic that the engine reads; one without a rule code, or with the code of a
 * syntax error, is a file that ruff could not parse, which is `S2-ENGINE-FAILED`.
 * @param {unknown} doc
 * @param {(filename: string) => string} name how a diagnostic names a file
 * @param {(message: string, instead: string) => import('../../base/diagnostics.mjs').ToolError} [unreadable] the error of output that cannot be read
 * @returns {any[]}
 */
function readDiagnostics(doc, name, unreadable = engineFailed) {
  if (!Array.isArray(doc)) throw unreadable('ruff JSON is not a list', 'check the ruff version');
  for (const d of doc) {
    const loc = d && typeof d === 'object' ? d.location : undefined;
    if (!d || typeof d !== 'object' || Array.isArray(d) || typeof d.filename !== 'string' || typeof d.message !== 'string' || !loc || typeof loc !== 'object' || !Number.isInteger(loc.row)) {
      throw unreadable('ruff printed a diagnostic without filename, message and location', 'check the ruff version');
    }
    if (d.code === READ_ERROR) {
      throw engineFailed(`ruff could not read ${name(d.filename)}: ${d.message}`, 'make the file readable as UTF-8 text, or exclude it from the scope of the guardrail');
    }
    if (d.code === null || d.code === undefined || d.code === '' || SYNTAX_CODES.includes(d.code)) {
      throw engineFailed(`ruff could not parse ${name(d.filename)}: ${d.message}`, 'fix the syntax error of the file, or exclude it from the scope of the guardrail');
    }
    if (typeof d.code !== 'string') throw unreadable(`ruff printed a diagnostic for ${name(d.filename)} whose code is not text`, 'check the ruff version');
  }
  return doc;
}

/**
 * @param {string} root
 * @param {any[]} doc
 * @param {Guardrail} guardrail
 * @param {string[]} excludes
 * @returns {RawFinding[]}
 */
function mapDiagnostics(root, doc, guardrail, excludes) {
  const { select: codes, ignore } = selection(guardrail);
  const select = ruleSelector(guardrail, excludes);
  /** @type {RawFinding[]} */
  const findings = [];
  for (const d of doc) {
    const code = d.code;
    if (codes !== null && !codes.some((c) => selectorCovers(c, code))) continue;
    if (ignore.some((c) => selectorCovers(c, code))) continue;
    const path = relativeToRoot(root, d.filename);
    if (!select(path)) continue;
    /** @type {RawFinding} */
    const finding = { guardrail: guardrail.id, path, subject: `${code} ${d.message}`, message: `${code} ${d.message}`, line: d.location.row };
    findings.push(finding);
  }
  return findings;
}

/**
 * The configured ruff command; a relative executable path (`python/.venv/bin/ruff`)
 * is resolved against the repository root.
 * @param {{ model: { root: string, policy: Record<string, any> } }} ctx
 * @returns {string[]}
 */
export function ruffCommand(ctx) {
  const cmd = writtenCommand(ctx);
  if (/[\\/]/.test(cmd[0]) && !isAbsolute(cmd[0])) cmd[0] = join(ctx.model.root, cmd[0]);
  return cmd;
}

/**
 * @param {{ model: { policy: Record<string, any> } }} ctx
 * @returns {string[]} the ruff command as the model writes it
 */
function writtenCommand(ctx) {
  const configured = ctx.model.policy?.engines?.ruff?.command;
  return Array.isArray(configured) && configured.length > 0 ? [...configured] : ['ruff'];
}

const MISSING_INSTEAD = 'install ruff on PATH or set policy.engines.ruff.command in .square2/policy.json, for example ["uv", "run", "--project", "python", "ruff"] or ["python/.venv/bin/ruff"]';

/**
 * @param {CheckContext} context
 * @param {CheckTarget[]} given
 * @returns {Promise<CheckResult[]>}
 */
async function checkMany(context, given) {
  const ctx = absoluteContext(context);
  const targets = absoluteTargets(given);
  const repoRoot = ctx.model.root;
  const excludes = excludesOf(ctx.model);
  const cmd = ruffCommand(ctx);
  const written = writtenCommand(ctx).join(' ');
  const roots = [repoRoot, ...targets.map((t) => t.root)];
  const how = { label: 'ruff', missing: MISSING_INSTEAD, notice: ctx.notice, roots };
  const version = await toolVersion(ctx.run, cmd, repoRoot, how).catch((err) => {
    if (err instanceof ToolError && err.code === 'S2-ENGINE-MISSING') throw engineMissing(`cannot run ${written}`, MISSING_INSTEAD);
    throw err;
  });
  /** @type {RawFinding[][]} */
  const found = targets.map(() => []);
  /** @type {Map<string, { sel: ReturnType<typeof selection>, items: { t: number, guardrail: Guardrail, files: string[] }[] }>} */
  const groups = new Map();
  for (const [t, target] of targets.entries()) {
    const all = (await target.files()).filter((p) => PY.test(p));
    for (const guardrail of target.guardrails) {
      const sel = selection(guardrail);
      const key = JSON.stringify(sel);
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { sel, items: [] }));
      g.items.push({ t, guardrail, files: all.filter(ruleSelector(guardrail, excludes)).map((p) => join(target.root, p)) });
    }
  }
  for (const g of groups.values()) {
    const files = [...new Set(g.items.flatMap((i) => i.files))];
    if (files.length === 0) continue;
    const select = [...(g.sel.select ? ['--select', g.sel.select.join(',')] : []), ...(g.sel.ignore.length > 0 ? ['--ignore', g.sel.ignore.join(',')] : [])];
    /** @type {any[]} */
    const diags = [];
    for (let i = 0; i < files.length; i += BATCH) {
      const res = await start(ctx.run, [...cmd, 'check', '--output-format', 'json', '--no-cache', '--exit-zero', ...select, ...g.sel.args, '--', ...files.slice(i, i + BATCH)], { cwd: repoRoot }, how);
      /** @param {string} message @param {string} instead */
      const unreadable = (message, instead) => {
        noticeProgram(ctx.notice, 'ruff', res, roots);
        return engineFailed(message, instead);
      };
      if (res.code !== 0) {
        noticeProgram(ctx.notice, 'ruff', res, roots);
        throw engineFailed(`ruff exited ${res.code}`, 'run ruff on its own and fix the configuration error that its notices show');
      }
      /** @param {string} fn */
      const name = (fn) => {
        for (const root of [...targets.map((t) => t.root), repoRoot]) {
          const rel = relativeToRoot(root, fn);
          if (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel)) return rel;
        }
        throw unreadable('ruff reported a file outside the repository', 'check the ruff command and its arguments; the notices show what ruff printed');
      };
      for (const line of res.stderr.split('\n')) {
        const failed = LINT_FAILED.exec(line.trim());
        if (failed) {
          const file = name(resolve(repoRoot, /** @type {string} */ (failed[1])));
          noticeProgram(ctx.notice, `ruff: ${file}`, { stderr: /** @type {string} */ (failed[2]) }, roots);
          throw engineFailed(`ruff could not read ${file}`, READ_INSTEAD);
        }
      }
      let doc;
      try {
        doc = JSON.parse(res.stdout);
      } catch {
        throw unreadable(NOT_JSON, NOT_JSON_INSTEAD);
      }
      diags.push(...readDiagnostics(doc, name, unreadable));
    }
    for (const item of g.items) {
      const mine = new Set(item.files);
      const root = targets[item.t].root;
      const own = diags.filter((d) => (mine.has(d.filename) || mine.has(join(root, relativeToRoot(root, d.filename)))));
      found[item.t].push(...mapDiagnostics(root, own, item.guardrail, excludes));
    }
  }
  return found.map((findings) => ({ findings, version, unknown: [] }));
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'ruff',
  fixtures: true,
  async check(ctx) {
    const [result] = await checkMany(ctx, [{ root: ctx.root, guardrails: ctx.guardrails, files: ctx.files }]);
    return result;
  },
  checkMany,
};
