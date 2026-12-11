import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { mapConcurrent, onInterrupt } from '../../base/process.mjs';
import { absoluteContext, absoluteTargets, engineFailed, engineMissing, excludesOf, fixtureVirtualPath, nodeBin, noticeProgram, optionsOf, relativeToRoot, ruleSelector, start, toolVersion } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').Guardrail} Guardrail */
/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../index.mjs').CheckContext} CheckContext */
/** @typedef {import('../index.mjs').CheckTarget} CheckTarget */
/** @typedef {import('../index.mjs').CheckResult} CheckResult */
/** @typedef {{ message: string, filename: string, code?: string | null, labels?: unknown[] }} Diagnostic */

const LINTABLE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
/** Oxlint lints the files of one start on all processors, so a start takes many files. */
const BATCH = 1000;
/** The names that Oxlint itself looks for; it refuses a directory that holds more than one. */
const DEFAULT_CONFIGS = ['.oxlintrc.json', '.oxlintrc.jsonc', 'oxlint.config.ts', 'oxlint.config.mts'];
const NOT_JSON = 'oxlint did not print JSON';
const NOT_JSON_INSTEAD = 'run `npx oxlint --format json <file>` and fix the reported error';
const SHAPE_INSTEAD = 'check the oxlint version';

/**
 * The plugin names that Oxlint takes for one plugin, mapped to one name; the names in its output
 * included (`next` for `nextjs`, `react-hooks` for rules of `react`).
 */
const PLUGIN_ALIASES = new Map([
  ['@next', 'nextjs'],
  ['@next/next', 'nextjs'],
  ['@typescript-eslint', 'typescript'],
  ['deepscan', 'oxc'],
  ['import-x', 'import'],
  ['jsx-a11y-x', 'jsx-a11y'],
  ['jsx_a11y', 'jsx-a11y'],
  ['jsx_a11y-x', 'jsx-a11y'],
  ['next', 'nextjs'],
  ['react-hooks', 'react'],
  ['react_hooks', 'react'],
  ['react_perf', 'react-perf'],
  ['typescript-eslint', 'typescript'],
  ['typescript_eslint', 'typescript'],
]);

/**
 * @param {string} name a plugin name as a configuration or the output of Oxlint writes it
 * @returns {string} the one name of the plugin: `eslint-plugin-` and `oxlint-plugin-` dropped as
 *   Oxlint drops them, then the aliases of Oxlint resolved
 */
function pluginName(name) {
  let plugin = name;
  const scoped = /^(@[^/]+)\/(.+)$/.exec(plugin);
  if (scoped) {
    const prefixed = /^(?:eslint|oxlint)-plugin(?:-(.+))?$/.exec(/** @type {string} */ (scoped[2]));
    if (prefixed) plugin = prefixed[1] === undefined ? /** @type {string} */ (scoped[1]) : `${scoped[1]}/${prefixed[1]}`;
  } else {
    const prefixed = /^(?:eslint|oxlint)-plugin-(.+)$/.exec(plugin);
    if (prefixed) plugin = /** @type {string} */ (prefixed[1]);
  }
  return PLUGIN_ALIASES.get(plugin) ?? plugin;
}

/**
 * One name for a rule of Oxlint: `plugin/rule`. It reads the name as a configuration writes it
 * (`no-console`, `eslint/no-console`, `typescript/no-explicit-any`,
 * `@typescript-eslint/no-explicit-any`, `@next/next/no-img-element`) and as the output writes it
 * (`eslint(no-console)`, `next(no-img-element)`). A name without a plugin is a rule of ESLint itself;
 * a scoped plugin ends at the last `/`, as in Oxlint.
 * @param {string} name
 * @returns {string}
 */
export function oxlintRuleKey(name) {
  const printed = /^(.+)\(([^()]+)\)$/.exec(name);
  if (printed) return `${pluginName(/** @type {string} */ (printed[1]))}/${printed[2]}`;
  const at = name.startsWith('@') ? name.lastIndexOf('/') : name.indexOf('/');
  if (at < 0) return `eslint/${name}`;
  return `${pluginName(name.slice(0, at))}/${name.slice(at + 1)}`;
}

/**
 * The diagnostics of `--format json`; output of another shape is `unreadable`.
 * @param {unknown} doc
 * @param {(message: string, instead: string) => import('../../base/diagnostics.mjs').ToolError} unreadable
 * @returns {{ diagnostics: Diagnostic[], files: number | null }} files: the number of files that Oxlint linted, when it says
 */
function readDiagnostics(doc, unreadable) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw unreadable('oxlint JSON is not an object', SHAPE_INSTEAD);
  const o = /** @type {Record<string, unknown>} */ (doc);
  if (!Array.isArray(o.diagnostics)) throw unreadable('oxlint JSON has no list of diagnostics', SHAPE_INSTEAD);
  for (const d of o.diagnostics) {
    const ok = d && typeof d === 'object' && !Array.isArray(d) && typeof d.message === 'string' && typeof d.filename === 'string'
      && (d.code === undefined || d.code === null || typeof d.code === 'string') && (d.labels === undefined || Array.isArray(d.labels));
    if (!ok) throw unreadable('oxlint printed a diagnostic without a message and a file name', SHAPE_INSTEAD);
  }
  return { diagnostics: o.diagnostics, files: typeof o.number_of_files === 'number' ? o.number_of_files : null };
}

/**
 * @param {Diagnostic} d
 * @returns {number | null} the first line that the diagnostic marks
 */
function lineOf(d) {
  const first = Array.isArray(d.labels) ? d.labels[0] : undefined;
  const span = first && typeof first === 'object' ? /** @type {{ span?: unknown }} */ (first).span : undefined;
  const line = span && typeof span === 'object' ? /** @type {{ line?: unknown }} */ (span).line : undefined;
  return typeof line === 'number' && Number.isInteger(line) && line >= 1 ? line : null;
}

/**
 * @param {string} stdout the output of `--format json`
 * @param {(message: string, instead: string) => import('../../base/diagnostics.mjs').ToolError} unreadable
 * @returns {{ diagnostics: Diagnostic[], files: number | null }}
 */
function parseOutput(stdout, unreadable) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw unreadable(NOT_JSON, NOT_JSON_INSTEAD);
  }
  return readDiagnostics(parsed, unreadable);
}

/**
 * Map `--format json` output to raw findings. Each guardrail names its rule in `options.rule`; a
 * diagnostic belongs to it when both name the same rule (see `oxlintRuleKey`). A diagnostic without
 * a code is a file that Oxlint could not parse: `S2-ENGINE-FAILED`, as a fatal message of ESLint.
 * @param {string} root
 * @param {string} stdout
 * @param {Guardrail[]} guardrails
 * @param {string[]} excludes
 * @param {(path: string) => string} [name] how a diagnostic names a root-relative path
 * @param {(message: string, instead: string) => import('../../base/diagnostics.mjs').ToolError} [unreadable] the error of output that cannot be read
 * @returns {RawFinding[]}
 */
export function mapOxlintOutput(root, stdout, guardrails, excludes, name = (path) => path, unreadable = engineFailed) {
  return findingsOf(root, parseOutput(stdout, unreadable).diagnostics, guardrails, excludes, name);
}

/**
 * @param {string} root
 * @param {Diagnostic[]} diagnostics
 * @param {Guardrail[]} guardrails
 * @param {string[]} excludes
 * @param {(path: string) => string} name
 * @returns {RawFinding[]}
 */
function findingsOf(root, diagnostics, guardrails, excludes, name) {
  const wanted = guardrails.map((g) => ({ guardrail: g, key: oxlintRuleKey(String(optionsOf(g).rule)), select: ruleSelector(g, excludes) }));
  /** @type {RawFinding[]} */
  const findings = [];
  for (const d of diagnostics) {
    const path = relativeToRoot(root, d.filename);
    if (typeof d.code !== 'string' || d.code === '') {
      throw engineFailed(`oxlint could not parse ${name(path)}: ${d.message}`, 'fix the syntax error of the file, or the parser settings of the Oxlint config');
    }
    const key = oxlintRuleKey(d.code);
    for (const w of wanted) {
      if (w.key !== key || !w.select(path)) continue;
      /** @type {RawFinding} */
      const finding = { guardrail: w.guardrail.id, path, subject: d.message, message: d.message };
      const line = lineOf(d);
      if (line !== null) finding.line = line;
      findings.push(finding);
    }
  }
  return findings;
}

/** @param {Guardrail[]} guardrails */
function checkRules(guardrails) {
  for (const g of guardrails) {
    const rule = optionsOf(g).rule;
    if (typeof rule !== 'string' || rule === '') {
      throw engineFailed(`guardrail ${g.id} has no options.rule`, 'set options.rule to the Oxlint rule as the config names it, for example typescript/no-explicit-any');
    }
  }
}

/**
 * The repository's Oxlint config, always passed explicitly, which also keeps Oxlint from loading the
 * config files of the directories below. Of the default names at most one may exist, as for Oxlint.
 * @param {CheckContext} ctx
 * @returns {string}
 */
function configFile(ctx) {
  const configured = ctx.model.policy?.engines?.oxlint?.config;
  const repoRoot = ctx.model.root;
  if (typeof configured === 'string' && configured !== '') {
    const file = join(repoRoot, configured);
    if (!existsSync(file)) throw engineMissing(`the Oxlint config ${configured} does not exist`, 'add the file or fix policy.engines.oxlint.config');
    return file;
  }
  const found = DEFAULT_CONFIGS.filter((c) => existsSync(join(repoRoot, c)));
  if (found.length === 0) {
    throw engineMissing('no Oxlint config found in the repository root', 'add .oxlintrc.json or oxlint.config.ts to the repository root or set policy.engines.oxlint.config');
  }
  if (found.length > 1) {
    throw engineFailed(`the repository root holds more than one Oxlint config: ${found.join(' and ')}`, 'keep one of them, as Oxlint requires, or set policy.engines.oxlint.config');
  }
  return join(repoRoot, /** @type {string} */ (found[0]));
}

/**
 * @param {{ code: number, stdout: string, stderr: string }} res
 * @param {(line: string) => void} notice
 * @param {readonly string[]} roots
 */
function exitOk(res, notice, roots) {
  if (res.code !== 0 && res.code !== 1) {
    noticeProgram(notice, 'oxlint', res, roots);
    throw engineFailed(`oxlint exited ${res.code}`, 'run oxlint on its own and fix the error that its notices show');
  }
}

/**
 * @param {{ code: number, stdout: string, stderr: string }} res
 * @param {(line: string) => void} notice
 * @param {readonly string[]} roots
 * @returns {(message: string, instead: string) => import('../../base/diagnostics.mjs').ToolError} the error of output that cannot be read, with the last lines of Oxlint as notices
 */
function unreadableOutput(res, notice, roots) {
  return (message, instead) => {
    noticeProgram(notice, 'oxlint', res, roots);
    return engineFailed(message === NOT_JSON && res.code !== 0 ? `${message} (it exited ${res.code})` : message, instead);
  };
}

/**
 * Build in `view` a view of the repository with each fixture file at its virtual path: the
 * directories on the way to a fixture file are made, every other entry of the repository at their
 * level is a symbolic link to it (`.git` at the top left out). Oxlint resolves the globs of a config,
 * its `extends` and its plugins from the path of the config as it is given, and a `tsconfig.json`
 * from the directories above a file, so in the view they resolve as in the repository; nothing is
 * written into the repository.
 * @param {string} repoRoot
 * @param {string} view an empty directory
 * @param {Map<string, string>} placed virtual path → absolute path of the fixture file
 */
export function buildView(repoRoot, view, placed) {
  /** @type {Set<string>} */
  const open = new Set(['']);
  for (const virtual of placed.keys()) {
    const parts = virtual.split('/');
    for (let i = 1; i < parts.length; i++) open.add(parts.slice(0, i).join('/'));
  }
  for (const dir of [...open].sort()) {
    const here = dir === '' ? view : join(view, ...dir.split('/'));
    mkdirSync(here, { recursive: true });
    const real = dir === '' ? repoRoot : join(repoRoot, ...dir.split('/'));
    /** @type {string[]} */
    let names = [];
    try {
      if (statSync(real).isDirectory()) names = readdirSync(real);
    } catch {
      names = [];
    }
    for (const name of names) {
      const rel = dir === '' ? name : `${dir}/${name}`;
      if ((dir === '' && name === '.git') || open.has(rel) || placed.has(rel)) continue;
      symlinkSync(join(real, name), join(here, name));
    }
  }
  for (const [virtual, file] of placed) writeFileSync(join(view, ...virtual.split('/')), readFileSync(file));
}

/**
 * Each fixture tree gets its own view of the repository (see `buildView`) in one temporary directory
 * of the call, removed at its end and on an interrupt, and one start of Oxlint in it on all its
 * lintable files at their virtual paths. A fixture file that the config ignores at its virtual path is
 * `S2-ENGINE-FAILED`: the guardrail could never see such a file.
 * @param {CheckContext} ctx with absolute roots
 * @param {CheckTarget[]} targets with absolute roots
 * @param {{ bin: string[], config: string, excludes: string[], version: string }} how
 * @returns {Promise<CheckResult[]>}
 */
async function checkFixtures(ctx, targets, how) {
  const { bin, config, excludes, version } = how;
  const repoRoot = ctx.model.root;
  const configRel = relative(repoRoot, config).split(sep).join('/');
  /** @type {{ t: number, placed: Map<string, string>, names: Map<string, string> }[]} */
  const jobs = [];
  for (const [t, target] of targets.entries()) {
    const first = target.guardrails[0];
    if (first === undefined) continue;
    /** @type {Map<string, string>} */
    const placed = new Map();
    /** @type {Map<string, string>} */
    const names = new Map();
    for (const rel of await target.files()) {
      if (!LINTABLE.test(rel)) continue;
      const virtual = fixtureVirtualPath(first, rel, excludes);
      if (virtual === null) {
        throw engineFailed(`guardrail ${first.id}: no path inside its scope can present the fixture file ${rel} (scope: ${(first.scope ?? []).join(', ')})`, 'widen the scope or narrow the exclude of the guardrail, or rename the fixture file');
      }
      const other = names.get(virtual);
      if (other !== undefined || virtual === configRel) {
        throw engineFailed(`guardrail ${first.id}: the fixture files ${other ?? configRel} and ${rel} would stand at the same path ${virtual}`, 'rename one of the fixture files');
      }
      placed.set(virtual, join(target.root, rel));
      names.set(virtual, rel);
    }
    if (placed.size > 0) jobs.push({ t, placed, names });
  }
  /** @type {RawFinding[][]} */
  const found = targets.map(() => []);
  if (jobs.length === 0) return found.map((findings) => ({ findings, version, unknown: [] }));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'square2-oxlint-')));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  const guard = onInterrupt(remove);
  /** @type {{ ok: boolean, error?: unknown }[]} */
  let outcomes;
  try {
    // A job does not start after an earlier one failed; every job ends before the directory goes.
    let failedAt = Infinity;
    outcomes = await mapConcurrent([...jobs.keys()], async (i) => {
      if (i > failedAt) return { ok: false };
      try {
        const { t, placed, names } = /** @type {typeof jobs[number]} */ (jobs[i]);
        const target = /** @type {CheckTarget} */ (targets[t]);
        const view = join(dir, String(t));
        try {
          buildView(repoRoot, view, placed);
        } catch (err) {
          const e = /** @type {any} */ (err);
          throw engineFailed(`cannot lay out the fixture files of ${target.guardrails[0]?.id} for Oxlint: ${e && typeof e.code === 'string' ? e.code : 'an error of the system'}`, 'check that the temporary directory is writable and that the fixture paths fit the repository');
        }
        const roots = [repoRoot, target.root, view];
        const argv = [...bin, '--config', join(view, ...configRel.split('/')), '--format', 'json', '--no-error-on-unmatched-pattern', '--threads', '1', '--', ...placed.keys()];
        const res = await start(ctx.run, argv, { cwd: view, cancelled: () => i > failedAt }, { label: 'oxlint', notice: ctx.notice, roots });
        exitOk(res, ctx.notice, roots);
        const { diagnostics, files } = parseOutput(res.stdout, unreadableOutput(res, ctx.notice, roots));
        const findings = findingsOf(view, diagnostics, target.guardrails, excludes, (path) => names.get(path) ?? path);
        if (files !== null && files < placed.size) {
          throw engineFailed(`guardrail ${target.guardrails[0]?.id}: Oxlint linted ${files} of the ${placed.size} fixture files at ${[...placed.keys()].join(', ')}; the config ignores the others there`, 'narrow the scope of the guardrail to files that the Oxlint config does not ignore (ignorePatterns)');
        }
        const own = /** @type {RawFinding[]} */ (found[t]);
        for (const f of findings) {
          const rel = names.get(f.path);
          if (rel !== undefined) own.push({ ...f, path: rel });
        }
        return { ok: true };
      } catch (error) {
        failedAt = Math.min(failedAt, i);
        return { ok: false, error };
      }
    });
  } finally {
    try {
      remove();
    } finally {
      guard();
    }
  }
  const failed = outcomes.find((o) => !o.ok);
  if (failed) throw failed.error;
  return found.map((findings) => ({ findings, version, unknown: [] }));
}

/**
 * A tree is linted in place, from its root, in batches with the files after `--`; fixture trees go
 * through `checkFixtures`. The config of the repository is always given, so the config files of
 * directories below cannot change what Oxlint reports.
 * @param {CheckContext} context
 * @param {CheckTarget[]} given
 * @returns {Promise<CheckResult[]>}
 */
async function checkMany(context, given) {
  const ctx = absoluteContext(context);
  const targets = absoluteTargets(given);
  for (const t of targets) checkRules(t.guardrails);
  const repoRoot = ctx.model.root;
  const excludes = excludesOf(ctx.model);
  const bin = nodeBin(ctx, 'oxlint', 'oxlint');
  const config = configFile(ctx);
  const version = await toolVersion(ctx.run, bin, repoRoot, { label: 'oxlint', notice: ctx.notice, roots: [repoRoot] });
  if (ctx.mode === 'fixture') return checkFixtures(ctx, targets, { bin, config, excludes, version });
  /** @type {CheckResult[]} */
  const results = [];
  for (const target of targets) {
    const roots = [repoRoot, target.root];
    const selectors = target.guardrails.map((g) => ruleSelector(g, excludes));
    const files = (await target.files()).filter((p) => LINTABLE.test(p) && selectors.some((s) => s(p)));
    /** @type {RawFinding[]} */
    const findings = [];
    for (let i = 0; i < files.length; i += BATCH) {
      const argv = [...bin, '--config', config, '--format', 'json', '--no-error-on-unmatched-pattern', '--', ...files.slice(i, i + BATCH)];
      const res = await start(ctx.run, argv, { cwd: target.root }, { label: 'oxlint', notice: ctx.notice, roots });
      exitOk(res, ctx.notice, roots);
      findings.push(...mapOxlintOutput(target.root, res.stdout, target.guardrails, excludes, (path) => path, unreadableOutput(res, ctx.notice, roots)));
    }
    results.push({ findings, version, unknown: [] });
  }
  return results;
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'oxlint',
  fixtures: true,
  async check(ctx) {
    const [result] = await checkMany(ctx, [{ root: ctx.root, guardrails: ctx.guardrails, files: ctx.files }]);
    return /** @type {CheckResult} */ (result);
  },
  checkMany,
};
