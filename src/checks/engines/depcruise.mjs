import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { mapConcurrent, onInterrupt } from '../../base/process.mjs';
import { noticeLabels, noticeSink } from '../../base/notices.mjs';
import { absoluteContext, absoluteTargets, engineFailed, engineMissing, excludesOf, globRoots, newToken, nodeBin, noticeGroup, noticeProgram, optionsOf, relativeToRoot, ruleSelector, start, tokenLine, toolVersion } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').Guardrail} Guardrail */
/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {string | string[]} PathPattern */
/**
 * A rule of the dependency-cruiser configuration, as far as the written-specifier match reads it.
 * @typedef {{ name: string, from?: { path?: PathPattern, pathNot?: PathPattern }, to?: { path?: PathPattern, pathNot?: PathPattern, dependencyTypes?: string[], dependencyTypesNot?: string[] } }} CruiseRule
 */

const DEFAULT_CONFIGS = ['.dependency-cruiser.cjs', '.dependency-cruiser.js', '.dependency-cruiser.mjs', '.dependency-cruiser.json'];

const LOAD_INSTEAD = 'make the dependency-cruiser config load on its own';
const READER = 'the dependency-cruiser configuration reader';
const NOT_JSON_INSTEAD = 'run `npx depcruise --output-type json <dir>` and fix the reported error';

/**
 * Reads a JavaScript configuration in its own program and prints its `options.tsConfig` and
 * `forbidden` rules on one line that starts with the token it was given.
 */
const CONFIG_READER = `
const { pathToFileURL } = await import('node:url');
const [token, file] = process.argv.slice(1);
let out;
try {
  const m = await import(pathToFileURL(file).href);
  const c = m.default ?? m;
  const ts = c && c.options && c.options.tsConfig;
  out = { tsConfig: ts && typeof ts === 'object' && !Array.isArray(ts) ? ts : null, forbidden: c && Array.isArray(c.forbidden) ? c.forbidden : [] };
} catch (err) {
  out = { error: err instanceof Error ? err.message.split('\\n')[0] : 'unknown error' };
}
process.stdout.write('\\n' + token + JSON.stringify(out) + '\\n', () => process.exit(0));
`;

/**
 * dependency-cruiser rule name for a guardrail: `options.rule`, else the
 * id after `S2-DEP-`, lowercased.
 * @param {Guardrail} guardrail
 * @returns {string}
 */
export function depcruiseRuleName(guardrail) {
  const rule = optionsOf(guardrail).rule;
  if (typeof rule === 'string' && rule !== '') return rule;
  return guardrail.id.replace(/^S2-DEP-/, '').toLowerCase();
}

/**
 * @param {string} specifier
 * @returns {boolean} whether the specifier is relative (`.`, `..`, `./x`, `../x`)
 */
export function isRelativeSpecifier(specifier) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../');
}

/**
 * @param {CruiseRule} rule
 * @param {unknown} pattern
 * @returns {string} one regular expression source; a list is its alternatives, an empty list matches nothing
 */
function patternSource(rule, pattern) {
  if (typeof pattern === 'string') return pattern;
  if (Array.isArray(pattern) && pattern.every((part) => typeof part === 'string')) {
    return pattern.length === 0 ? '(?!)' : pattern.map((part) => `(?:${part})`).join('|');
  }
  throw engineFailed(`dependency-cruiser rule ${rule.name} has a path pattern that is no text and no list of texts: ${JSON.stringify(pattern) ?? typeof pattern}`, `write the path patterns of the rule ${rule.name} in the dependency-cruiser config as text or a list of texts`);
}

/**
 * @param {CruiseRule} rule
 * @param {unknown} side the `from` or `to` object of the rule
 * @param {'path' | 'pathNot'} key
 * @returns {string | null} the regular expression source of the pattern, or null when it is missing
 */
function sourceOf(rule, side, key) {
  if (!side || typeof side !== 'object') return null;
  const value = /** @type {Record<string, unknown>} */ (side)[key];
  return value === undefined ? null : patternSource(rule, value);
}

/**
 * @param {string} pattern
 * @param {(string | undefined)[]} groups the match of `from.path`, its groups at their numbers
 * @returns {string} the pattern with `$1`, `$2`, … replaced by the groups that took part
 */
function withGroups(pattern, groups) {
  return pattern.replace(/\$(\d+)/g, (full, index) => {
    const n = Number(index);
    return n > 0 && typeof groups[n] === 'string' ? groups[n] : full;
  });
}

/**
 * @param {CruiseRule} rule
 * @param {string} source
 * @returns {RegExp}
 */
function ruleRegExp(rule, source) {
  try {
    return new RegExp(source);
  } catch (err) {
    throw engineFailed(`dependency-cruiser rule ${rule.name} has an invalid path pattern ${JSON.stringify(source)}: ${err instanceof Error ? err.message : 'invalid'}`, `fix the path patterns of the rule ${rule.name} in the dependency-cruiser config`);
  }
}

/**
 * Whether the written specifier of a dependency breaks a rule whose `to.path` names it. A relative
 * specifier is never matched by its text; `to.pathNot` excludes by the specifier and by the resolved path.
 * @param {CruiseRule} rule
 * @param {string} fromPath
 * @param {{ module?: unknown, resolved?: unknown, dependencyTypes?: unknown }} dep
 * @returns {boolean}
 */
export function matchesSpecifier(rule, fromPath, dep) {
  const fromNot = sourceOf(rule, rule.from, 'pathNot');
  const fromPattern = sourceOf(rule, rule.from, 'path');
  const toPattern = sourceOf(rule, rule.to, 'path');
  const toNot = sourceOf(rule, rule.to, 'pathNot');
  const specifier = typeof dep.module === 'string' ? dep.module : '';
  if (!specifier || isRelativeSpecifier(specifier) || toPattern === null || !rule.to) return false;
  /** @type {(string | undefined)[]} */
  let groups = [];
  if (fromPattern !== null) {
    const match = ruleRegExp(rule, fromPattern).exec(fromPath);
    if (!match) return false;
    groups = [...match];
  }
  if (fromNot !== null && ruleRegExp(rule, fromNot).test(fromPath)) return false;
  if (!ruleRegExp(rule, withGroups(toPattern, groups)).test(specifier)) return false;
  if (toNot !== null) {
    const not = ruleRegExp(rule, withGroups(toNot, groups));
    const resolved = typeof dep.resolved === 'string' ? dep.resolved.replaceAll('\\', '/') : '';
    if (not.test(specifier) || (resolved !== '' && not.test(resolved))) return false;
  }
  const types = (Array.isArray(dep.dependencyTypes) ? dep.dependencyTypes : []).filter((t) => t !== 'local');
  if (Array.isArray(rule.to.dependencyTypes) && !rule.to.dependencyTypes.some((t) => types.includes(t))) return false;
  if (Array.isArray(rule.to.dependencyTypesNot) && rule.to.dependencyTypesNot.some((t) => types.includes(t))) return false;
  return true;
}

/**
 * Map `--output-type json` output to raw findings. The subject is the module
 * specifier as written (`unresolvedTo`), never the resolved file. A guardrail
 * with `options.match_specifier` also reports every dependency whose written
 * specifier matches its rule in `cruiseRules` and that the tool did not report; the engine has
 * checked that the rule is there.
 * @param {string} root
 * @param {string} stdout
 * @param {Guardrail[]} guardrails
 * @param {string[]} excludes
 * @param {CruiseRule[]} [cruiseRules] the `forbidden` rules of the configuration
 * @param {(message: string, instead: string) => import('../../base/diagnostics.mjs').ToolError} [unreadable] the error of output that cannot be read
 * @returns {RawFinding[]}
 */
export function mapDepcruiseOutput(root, stdout, guardrails, excludes, cruiseRules = [], unreadable = engineFailed) {
  let doc;
  try {
    doc = JSON.parse(stdout);
  } catch {
    throw unreadable('dependency-cruiser did not print JSON', NOT_JSON_INSTEAD);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.summary || typeof doc.summary !== 'object' || !Array.isArray(doc.summary.violations)) {
    throw unreadable('dependency-cruiser JSON has no list of violations', NOT_JSON_INSTEAD);
  }
  const list = doc.summary.violations;
  const entries = guardrails.map((g) => ({ guardrail: g, name: depcruiseRuleName(g), select: ruleSelector(g, excludes) }));
  const byName = new Map(entries.map((e) => [e.name, e]));
  /** @type {RawFinding[]} */
  const findings = [];
  for (const v of list) {
    if (!v || typeof v !== 'object' || typeof v.from !== 'string' || typeof v.to !== 'string' || !v.rule || typeof v.rule !== 'object' || typeof v.rule.name !== 'string' || (v.unresolvedTo !== undefined && typeof v.unresolvedTo !== 'string')) {
      throw unreadable('dependency-cruiser printed a violation without from, to and a rule name', NOT_JSON_INSTEAD);
    }
    const hit = byName.get(v.rule.name);
    if (!hit) continue;
    const path = relativeToRoot(root, v.from);
    if (!hit.select(path)) continue;
    const specifier = typeof v.unresolvedTo === 'string' && v.unresolvedTo !== '' ? v.unresolvedTo : v.to;
    findings.push({ guardrail: hit.guardrail.id, path, subject: specifier, message: `imports ${specifier}` });
  }
  const bySpecifier = entries.filter((e) => optionsOf(e.guardrail).match_specifier === true).flatMap((e) => {
    const rule = cruiseRules.find((r) => r && typeof r === 'object' && r.name === e.name);
    return rule ? [{ ...e, rule }] : [];
  });
  if (bySpecifier.length === 0) return findings;
  if (!Array.isArray(doc.modules)) throw unreadable('dependency-cruiser JSON has no list of modules', NOT_JSON_INSTEAD);
  /** @param {string} guardrail @param {string} path @param {string} subject */
  const key = (guardrail, path, subject) => `${guardrail}\0${path}\0${subject}`;
  const seen = new Set(findings.map((f) => key(f.guardrail, f.path, f.subject)));
  for (const mod of doc.modules) {
    if (!mod || typeof mod !== 'object' || typeof mod.source !== 'string' || !Array.isArray(mod.dependencies)) {
      throw unreadable('dependency-cruiser printed a module without source and a list of dependencies', NOT_JSON_INSTEAD);
    }
    const from = mod.source.replaceAll('\\', '/');
    const path = relativeToRoot(root, mod.source);
    for (const dep of mod.dependencies) {
      if (!dep || typeof dep !== 'object' || typeof dep.module !== 'string') {
        throw unreadable(`dependency-cruiser printed a dependency of ${path} without its module`, NOT_JSON_INSTEAD);
      }
      if (dep.module === '') continue;
      for (const e of bySpecifier) {
        if (Array.isArray(dep.rules) && dep.rules.some((/** @type {any} */ r) => r && r.name === e.name)) continue;
        if (!e.select(path) || !matchesSpecifier(e.rule, from, dep)) continue;
        const k = key(e.guardrail.id, path, dep.module);
        if (seen.has(k)) continue;
        seen.add(k);
        findings.push({ guardrail: e.guardrail.id, path, subject: dep.module, message: `imports ${dep.module}` });
      }
    }
  }
  return findings;
}

/**
 * The repository's dependency-cruiser config file.
 * @param {import('../index.mjs').CheckContext} ctx
 * @returns {string}
 */
function configFile(ctx) {
  const configured = ctx.model.policy?.engines?.depcruise?.config;
  const repoRoot = ctx.model.root;
  const config = typeof configured === 'string' && configured !== '' ? join(repoRoot, configured) : DEFAULT_CONFIGS.map((c) => join(repoRoot, c)).find((c) => existsSync(c));
  if (!config || !existsSync(config)) {
    throw engineMissing('no dependency-cruiser config found', 'add .dependency-cruiser.cjs to the repository root or set policy.engines.depcruise.config');
  }
  return config;
}

/**
 * The `options.tsConfig` and `forbidden` rules of the configuration. A JavaScript configuration is
 * loaded by its own Node program, started through `run`.
 * @param {import('../index.mjs').CheckContext} ctx
 * @param {string} config
 * @returns {Promise<{ tsConfig: Record<string, any> | null, forbidden: CruiseRule[] }>}
 */
async function readConfig(ctx, config) {
  const shown = relative(ctx.model.root, config).split(sep).join('/');
  /** @type {any} */
  let loaded;
  /** @type {{ code: number, stdout: string, stderr: string } | null} */
  let printed = null;
  const roots = [ctx.model.root];
  /** @param {string} what */
  const unreadable = (what) => {
    if (printed) noticeProgram(ctx.notice, READER, printed, roots);
    return engineFailed(`cannot load ${shown}: ${READER} ${what}`, LOAD_INSTEAD);
  };
  if (config.endsWith('.json')) {
    try {
      const c = JSON.parse(readFileSync(config, 'utf8'));
      const ts = c && c.options && c.options.tsConfig;
      loaded = { tsConfig: ts && typeof ts === 'object' ? ts : null, forbidden: c && Array.isArray(c.forbidden) ? c.forbidden : [] };
    } catch (err) {
      const e = /** @type {any} */ (err);
      loaded = { error: e && typeof e.code === 'string' ? `${e.code}` : err instanceof Error ? err.message : 'unknown error' };
    }
  } else {
    const token = newToken();
    const res = await start(ctx.run, [process.execPath, '--input-type=module', '--eval', CONFIG_READER, '--', token, config], { cwd: ctx.model.root }, { label: READER, notice: ctx.notice, roots });
    printed = res;
    if (res.code !== 0) {
      noticeProgram(ctx.notice, READER, res, roots);
      throw engineFailed(`cannot load ${shown}: ${READER} failed: it exited ${res.code}`, `${LOAD_INSTEAD}; the notices show its error`);
    }
    const line = tokenLine(res.stdout, token);
    if (line === null) throw unreadable('printed no result');
    try {
      loaded = JSON.parse(line);
    } catch {
      loaded = undefined;
    }
    if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) throw unreadable('printed unreadable output');
    if (typeof loaded.error === 'string') {
      noticeProgram(ctx.notice, `${READER}: ${shown}`, { stderr: loaded.error }, roots);
      throw engineFailed(`cannot load ${shown}: loading it threw an error`, `${LOAD_INSTEAD}; the notices show the error`);
    }
  }
  if (typeof loaded.error === 'string') throw engineFailed(`cannot load ${shown}: ${loaded.error}`, LOAD_INSTEAD);
  const tsOk = loaded.tsConfig === null || (typeof loaded.tsConfig === 'object' && !Array.isArray(loaded.tsConfig));
  if (!tsOk || !Array.isArray(loaded.forbidden)) {
    throw unreadable('printed unreadable output');
  }
  return { tsConfig: loaded.tsConfig, forbidden: loaded.forbidden };
}

/**
 * Write a temporary config that extends the repository's and pins `tsConfig` to an
 * absolute file, so the cruise can run with its working directory in any tree
 * (fixtures, worktrees) while `from.path` anchors stay relative to that tree.
 * The tsconfig is taken from the checked tree when it has one, else from the
 * repository root.
 * @param {string} path the file to write, in the temporary directory of the call
 * @param {string} config
 * @param {Record<string, any> | null} ts
 * @param {string} root
 */
function writeWrapper(path, config, ts, root) {
  /** @type {Record<string, unknown>} */
  const options = {};
  if (ts && typeof ts.fileName === 'string') {
    const inRoot = isAbsolute(ts.fileName) ? ts.fileName : join(root, ts.fileName);
    const inRepo = isAbsolute(ts.fileName) ? ts.fileName : join(dirname(config), ts.fileName);
    options.tsConfig = { ...ts, fileName: existsSync(inRoot) ? inRoot : inRepo };
  }
  writeFileSync(path, `module.exports = ${JSON.stringify({ extends: config, options })};\n`);
}

/**
 * One read of the configuration for all targets; one cruise for each target, in its tree, in the
 * order of the targets with at most as many at once as the machine has processors (and as `run`
 * lets through). A target does not start after an earlier one failed, also when it already waits for
 * a place of `run` (its `cancelled` option holds then). The wrapper configurations
 * lie in one temporary directory of the call, removed at its end and on an interrupt. The notices of
 * each cruise are kept in their groups and given in the order of the targets; the results and the
 * error are those of the targets in their order.
 * @param {import('../index.mjs').CheckContext} context
 * @param {import('../index.mjs').CheckTarget[]} given
 * @returns {Promise<import('../index.mjs').CheckResult[]>}
 */
async function checkMany(context, given) {
  const ctx = absoluteContext(context);
  const targets = absoluteTargets(given);
  const bin = nodeBin(ctx, 'depcruise', 'dependency-cruiser');
  const config = configFile(ctx);
  const version = await toolVersion(ctx.run, bin, ctx.model.root, { label: 'dependency-cruiser', notice: ctx.notice, roots: [ctx.model.root] });
  const excludes = excludesOf(ctx.model);
  const rootsOf = targets.map((t) => globRoots(t.guardrails.flatMap((g) => g.scope ?? [])).filter((r) => existsSync(join(t.root, r))));
  if (rootsOf.every((roots) => roots.length === 0)) return targets.map(() => ({ findings: [], version, unknown: [] }));
  const { tsConfig, forbidden } = await readConfig(ctx, config);
  for (const g of targets.flatMap((t) => t.guardrails)) {
    if (optionsOf(g).match_specifier !== true) continue;
    const name = depcruiseRuleName(g);
    if (!forbidden.some((r) => r && typeof r === 'object' && r.name === name)) {
      throw engineFailed(`guardrail ${g.id} sets match_specifier and the dependency-cruiser config has no forbidden rule named ${name}`, `add a forbidden rule named ${name} to the dependency-cruiser config itself (not through extends), or set options.rule of the guardrail to its name`);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'square2-depcruise-'));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  const guard = onInterrupt(remove);
  /** @type {Array<{ groups: string[][], ok: boolean, result?: import('../index.mjs').CheckResult, error?: unknown }>} */
  let outcomes;
  try {
    let failedAt = Infinity;
    outcomes = await mapConcurrent([...targets.keys()], async (i) => {
      /** @type {string[][]} */
      const groups = [];
      if (i > failedAt) return { groups, ok: false };
      const notice = noticeSink((/** @type {string} */ line) => { groups.push([line]); }, { group: (lines) => { groups.push(lines); }, labels: noticeLabels(ctx.notice) });
      try {
        const target = /** @type {import('../index.mjs').CheckTarget} */ (targets[i]);
        return { groups, ok: true, result: await cruise(ctx, target, /** @type {string[]} */ (rootsOf[i]), { bin, config, tsConfig, forbidden, excludes, version, notice, wrapper: join(dir, `wrapper-${i}.cjs`), cancelled: () => i > failedAt }) };
      } catch (error) {
        failedAt = Math.min(failedAt, i);
        return { groups, ok: false, error };
      }
    }, Math.max(1, availableParallelism()));
  } finally {
    try {
      remove();
    } finally {
      guard();
    }
  }
  /** @type {import('../index.mjs').CheckResult[]} */
  const results = [];
  for (const o of outcomes) {
    for (const g of o.groups) noticeGroup(ctx.notice, g);
    if (!o.ok || !o.result) throw o.error;
    results.push(o.result);
  }
  return results;
}

/**
 * One cruise of one target in its tree, with its own wrapper configuration, written when it starts.
 * @param {import('../index.mjs').CheckContext} ctx
 * @param {import('../index.mjs').CheckTarget} target
 * @param {string[]} roots
 * @param {{ bin: string[], config: string, tsConfig: Record<string, any> | null, forbidden: CruiseRule[], excludes: string[], version: string, notice: (line: string) => void, wrapper: string, cancelled: () => boolean }} how
 *   cancelled: given to `run`, which starts no program when it holds (an earlier target failed); the
 *   outcome of such a cruise is never read, because the call throws the error of the earlier target
 * @returns {Promise<import('../index.mjs').CheckResult>}
 */
async function cruise(ctx, target, roots, how) {
  const { bin, config, tsConfig, forbidden, excludes, version, notice, wrapper, cancelled } = how;
  if (roots.length === 0) return { findings: [], version, unknown: [] };
  writeWrapper(wrapper, config, tsConfig, target.root);
  const shownRoots = [ctx.model.root, target.root];
  const res = await start(ctx.run, [...bin, '--config', wrapper, '--output-type', 'json', '--', ...roots], { cwd: target.root, cancelled }, { label: 'dependency-cruiser', notice, roots: shownRoots });
  if (res.stdout.trim() === '') {
    noticeProgram(notice, 'dependency-cruiser', res, shownRoots);
    throw engineFailed(`dependency-cruiser exited ${res.code} without output`, 'run dependency-cruiser on its own and fix the error that its notices show');
  }
  /** @param {string} message @param {string} instead */
  const unreadable = (message, instead) => {
    noticeProgram(notice, 'dependency-cruiser', res, shownRoots);
    return engineFailed(message === 'dependency-cruiser did not print JSON' && res.code !== 0 ? `${message} (it exited ${res.code})` : message, instead);
  };
  return { findings: mapDepcruiseOutput(target.root, res.stdout, target.guardrails, excludes, forbidden, unreadable), version, unknown: [] };
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'depcruise',
  fixtures: true,
  async check(ctx) {
    const [result] = await checkMany(ctx, [{ root: ctx.root, guardrails: ctx.guardrails, files: ctx.files }]);
    return result;
  },
  checkMany,
};
