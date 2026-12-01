import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { globExamples } from '../../base/glob.mjs';
import { mapConcurrent } from '../../base/process.mjs';
import { absoluteContext, absoluteTargets, engineFailed, engineMissing, excludesOf, nodeBin, noticeProgram, optionsOf, readSource, relativeToRoot, ruleSelector, start, toolVersion } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').Guardrail} Guardrail */
/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../index.mjs').CheckContext} CheckContext */
/** @typedef {import('../index.mjs').CheckTarget} CheckTarget */
/** @typedef {import('../index.mjs').CheckResult} CheckResult */

const LINTABLE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const BATCH = 400;
const DEFAULT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts'];
const NOT_JSON = 'eslint did not print JSON';
const NOT_JSON_INSTEAD = 'run `npx eslint --format json <file>` and fix the reported error';
const SHAPE_INSTEAD = 'check the eslint version and formatter';

/**
 * Check every result and message that the engine reads; a message of a file that ESLint could not
 * parse is `S2-ENGINE-FAILED`.
 * @param {unknown} doc
 * @param {(filePath: string) => string} name how a diagnostic names a file
 * @param {(message: string, instead: string) => import('../../base/diagnostics.mjs').ToolError} [unreadable] the error of output that cannot be read
 * @returns {any[]}
 */
function readResults(doc, name, unreadable = engineFailed) {
  if (!Array.isArray(doc)) throw unreadable('eslint JSON is not a list of results', SHAPE_INSTEAD);
  for (const file of doc) {
    if (!file || typeof file !== 'object' || Array.isArray(file) || typeof file.filePath !== 'string' || !Array.isArray(file.messages)) {
      throw unreadable('eslint printed a result without filePath and a list of messages', SHAPE_INSTEAD);
    }
    for (const m of file.messages) {
      if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.message !== 'string' || !(typeof m.ruleId === 'string' || m.ruleId === null || m.ruleId === undefined)) {
        throw unreadable(`eslint printed a message for ${name(file.filePath)} that cannot be read`, SHAPE_INSTEAD);
      }
      if (m.fatal === true) {
        throw engineFailed(`eslint could not parse ${name(file.filePath)}: ${m.message}`, 'fix the syntax error of the file, or the parser settings of the ESLint config');
      }
    }
  }
  return doc;
}

/**
 * Map `--format json` output to raw findings. Each guardrail names its
 * ESLint rule in `options.rule`.
 * @param {string} root
 * @param {string} stdout
 * @param {Guardrail[]} guardrails
 * @param {string[]} excludes
 * @param {(path: string) => string} [name] how a diagnostic names a root-relative path
 * @returns {RawFinding[]}
 */
export function mapEslintOutput(root, stdout, guardrails, excludes, name = (path) => path) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw engineFailed(NOT_JSON, NOT_JSON_INSTEAD);
  }
  const doc = readResults(parsed, (fp) => name(relativeToRoot(root, fp)));
  const wanted = guardrails.map((g) => {
    const rule = optionsOf(g).rule;
    return { guardrail: g, name: typeof rule === 'string' ? rule : '', select: ruleSelector(g, excludes) };
  });
  /** @type {RawFinding[]} */
  const findings = [];
  for (const file of doc) {
    const path = relativeToRoot(root, file.filePath);
    for (const m of file.messages) {
      if (typeof m.ruleId !== 'string') continue;
      for (const w of wanted) {
        if (w.name !== m.ruleId || !w.select(path)) continue;
        /** @type {RawFinding} */
        const finding = { guardrail: w.guardrail.id, path, subject: m.message, message: m.message };
        if (typeof m.line === 'number') finding.line = m.line;
        findings.push(finding);
      }
    }
  }
  return findings;
}

/**
 * @param {Guardrail[]} guardrails
 */
function checkRules(guardrails) {
  for (const g of guardrails) {
    const rule = optionsOf(g).rule;
    if (typeof rule !== 'string' || rule === '') {
      throw engineFailed(`guardrail ${g.id} has no options.rule`, 'set options.rule to the ESLint rule id, for example no-restricted-imports');
    }
  }
}

/**
 * The repository's root ESLint config, always passed explicitly.
 * @param {CheckContext} ctx
 * @returns {string}
 */
function configFile(ctx) {
  const configured = ctx.model.policy?.engines?.eslint?.config;
  const repoRoot = ctx.model.root;
  const file = typeof configured === 'string' && configured !== '' ? join(repoRoot, configured) : DEFAULT_CONFIGS.map((c) => join(repoRoot, c)).find((c) => existsSync(c));
  if (!file || !existsSync(file)) {
    throw engineMissing('no ESLint config found in the repository root', 'add eslint.config.mjs to the repository root or set policy.engines.eslint.config');
  }
  return file;
}

/**
 * @param {string} path
 * @returns {boolean} whether the path stays inside the repository
 */
function insideRepository(path) {
  const p = posix.normalize(path);
  return p !== '..' && !p.startsWith('../') && !posix.isAbsolute(p) && p !== '.';
}

/**
 * The places where a fixture file can stand for one example of a scope glob, in the order they are tried.
 * @param {string} example
 * @param {string} rel fixture-relative path
 * @returns {string[]}
 */
function placesFor(example, rel) {
  const dir = posix.dirname(example);
  /** @param {string} path */
  const under = (path) => (dir === '.' ? path : `${dir}/${path}`);
  const places = [under(`__square2_fixture__/${rel}`), `${example}/__square2_fixture__/${rel}`];
  if (!rel.includes('/')) places.push(under(`__square2_fixture__${rel}`));
  places.push(under(rel));
  const ext = posix.extname(rel);
  if (ext !== '' && posix.extname(example) === ext) places.push(example);
  return places;
}

/**
 * Where a fixture file is presented to ESLint: inside the guardrail's scope, so the repository's
 * `files` globs and base path apply even when the fixtures live outside the repository. For each
 * scope glob in order and each of its examples, the places of `placesFor` are tried; the first
 * that the guardrail selects and that stays inside the repository wins.
 * @param {{ scope?: string[], exclude?: string[] }} guardrail
 * @param {string} rel fixture-relative path
 * @param {string[]} [excludes] global excludes
 * @returns {string | null} repository-relative virtual path, or null when no place is in scope
 */
export function fixtureVirtualPath(guardrail, rel, excludes = []) {
  const select = ruleSelector(guardrail, excludes);
  for (const glob of guardrail.scope ?? []) {
    /** @type {string[]} */
    let examples;
    try {
      examples = globExamples(glob);
    } catch {
      continue;
    }
    for (const example of examples) {
      for (const place of placesFor(example, rel)) {
        if (insideRepository(place) && select(place)) return posix.normalize(place);
      }
    }
  }
  return null;
}

/**
 * @param {any[]} results
 * @param {CheckTarget} target
 * @param {(filePath: string) => string | null} toRel
 * @param {string[]} excludes
 * @param {(path: string) => string} [name]
 * @returns {RawFinding[]}
 */
function mapResults(results, target, toRel, excludes, name) {
  /** @type {any[]} */
  const own = [];
  for (const r of results) {
    const rel = toRel(r.filePath);
    if (rel !== null) own.push({ ...r, filePath: rel });
  }
  return mapEslintOutput(target.root, JSON.stringify(own), target.guardrails, excludes, name);
}

/**
 * The results of one start of ESLint; output that is no JSON or cannot be read is `S2-ENGINE-FAILED`,
 * with the last lines of ESLint as notices.
 * @param {{ code: number, stdout: string, stderr: string }} res
 * @param {(filePath: string) => string} name how a diagnostic names a file
 * @param {(line: string) => void} notice
 * @param {readonly string[]} roots
 * @returns {any[]}
 */
function parseResults(res, name, notice, roots) {
  /** @param {string} message @param {string} instead */
  const unreadable = (message, instead) => {
    noticeProgram(notice, 'eslint', res, roots);
    return engineFailed(message, instead);
  };
  let doc;
  try {
    doc = JSON.parse(res.stdout);
  } catch {
    throw unreadable(res.code === 0 ? NOT_JSON : `${NOT_JSON} (it exited ${res.code})`, NOT_JSON_INSTEAD);
  }
  return readResults(doc, name, unreadable);
}

/**
 * @param {{ code: number, stdout: string, stderr: string }} res
 * @param {(line: string) => void} notice
 * @param {readonly string[]} roots
 */
function exitOk(res, notice, roots) {
  if (res.code !== 0 && res.code !== 1) {
    noticeProgram(notice, 'eslint', res, roots);
    throw engineFailed(`eslint exited ${res.code}`, 'run eslint on its own and fix the configuration error that its notices show');
  }
}

/**
 * Trees are linted in place (batched, files after `--`); a fixture run feeds each
 * fixture file through `--stdin` under a virtual path inside the guardrail's scope.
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
  const bin = nodeBin(ctx, 'eslint', 'eslint');
  const config = configFile(ctx);
  /** @param {string} root */
  const how = (root) => ({ label: 'eslint', notice: ctx.notice, roots: [repoRoot, root] });
  const version = await toolVersion(ctx.run, bin, repoRoot, how(repoRoot));
  const flags = ['--format', 'json', '--no-warn-ignored', '--config', config];
  /** @type {RawFinding[][]} */
  const found = targets.map(() => []);
  if (ctx.mode === 'fixture') {
    /** @type {{ t: number, rel: string, virtualRel: string }[]} */
    const jobs = [];
    for (const [t, target] of targets.entries()) {
      if (target.guardrails.length === 0) continue;
      const first = target.guardrails[0];
      for (const rel of await target.files()) {
        if (!LINTABLE.test(rel)) continue;
        const virtualRel = fixtureVirtualPath(first, rel, excludes);
        if (virtualRel === null) {
          throw engineFailed(`guardrail ${first.id}: no path inside its scope can present the fixture file ${rel} (scope: ${(first.scope ?? []).join(', ')})`, 'widen the scope or narrow the exclude of the guardrail, or rename the fixture file');
        }
        jobs.push({ t, rel, virtualRel });
      }
    }
    const outs = await mapConcurrent(jobs, async ({ t, rel, virtualRel }) => {
      const virtual = join(repoRoot, virtualRel);
      const res = await start(ctx.run, [...bin, ...flags, '--no-ignore', '--stdin', '--stdin-filename', virtual], { cwd: repoRoot, input: readSource(targets[t].root, rel) }, how(targets[t].root));
      exitOk(res, ctx.notice, [repoRoot, targets[t].root]);
      return { t, rel, virtual, virtualRel, results: parseResults(res, () => rel, ctx.notice, [repoRoot, targets[t].root]) };
    });
    for (const o of outs) {
      const mapped = mapResults(o.results, targets[o.t], (fp) => (fp === o.virtual || relativeToRoot(repoRoot, fp) === o.virtualRel ? o.virtualRel : null), excludes, () => o.rel);
      found[o.t].push(...mapped.map((f) => ({ ...f, path: o.rel })));
    }
    return found.map((findings) => ({ findings, version, unknown: [] }));
  }
  for (const [t, target] of targets.entries()) {
    const selectors = target.guardrails.map((g) => ruleSelector(g, excludes));
    const files = (await target.files()).filter((p) => LINTABLE.test(p) && selectors.some((s) => s(p)));
    for (let i = 0; i < files.length; i += BATCH) {
      const res = await start(ctx.run, [...bin, ...flags, '--', ...files.slice(i, i + BATCH).map((p) => join(target.root, p))], { cwd: target.root }, how(target.root));
      exitOk(res, ctx.notice, [repoRoot, target.root]);
      found[t].push(...mapResults(parseResults(res, (fp) => relativeToRoot(target.root, fp), ctx.notice, [repoRoot, target.root]), target, (fp) => relativeToRoot(target.root, fp), excludes));
    }
  }
  return found.map((findings) => ({ findings, version, unknown: [] }));
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'eslint',
  fixtures: true,
  async check(ctx) {
    const [result] = await checkMany(ctx, [{ root: ctx.root, guardrails: ctx.guardrails, files: ctx.files }]);
    return result;
  },
  checkMany,
};
