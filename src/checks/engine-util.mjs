import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, win32 } from 'node:path';
import { ToolError } from '../base/diagnostics.mjs';
import { isDirectory } from '../base/git.mjs';
import { toPosixPath } from '../base/fingerprint.mjs';
import { globExamples, isPattern, matchAny } from '../base/glob.mjs';
import { noticeProgram, realRoot } from '../base/notices.mjs';

/** @typedef {import('../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('../model/load.mjs').Model} Model */
/** @typedef {import('../base/process.mjs').Run} Run */
/** @typedef {import('../base/process.mjs').RunOptions} RunOptions */

/**
 * @param {string} message
 * @param {string} instead
 * @returns {ToolError}
 */
export function engineMissing(message, instead) {
  return new ToolError('S2-ENGINE-MISSING', message, instead);
}

/**
 * @param {string} message
 * @param {string} instead
 * @returns {ToolError}
 */
export function engineFailed(message, instead) {
  return new ToolError('S2-ENGINE-FAILED', message, instead);
}

/**
 * How a start names its program in lines and notices.
 * @typedef {object} StartLabels
 * @property {string} label the program as a line names it, never an element of the argv as it is started
 * @property {string} [missing] the fix when the program does not exist
 * @property {(line: string) => void} notice gets the last lines of a program that is stopped
 * @property {readonly string[]} roots the roots that the notices show as `.`
 */

/**
 * @param {unknown} err
 * @returns {string} the code of an error of the system, or a fixed text
 */
function systemCode(err) {
  const e = /** @type {any} */ (err);
  return e && typeof e.code === 'string' ? e.code : 'an error of the system';
}

/**
 * Start a program through `run`. A program that does not exist is `S2-ENGINE-MISSING`; one that cannot
 * start or is stopped by a signal or the time limit is `S2-ENGINE-FAILED`. A stop counts as one by the
 * time limit when the result says `timedOut`. A call whose `cancelled` held started no program: it is
 * `S2-ENGINE-FAILED` with its own text, never a stop by a signal. The lines name the program by its label, an error of
 * the system by its code; the last lines of a stopped program are notices.
 * @param {Run} run
 * @param {string[]} argv
 * @param {RunOptions} opts
 * @param {StartLabels} labels
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export async function start(run, argv, opts, labels) {
  const label = labels?.label ?? argv[0];
  const notice = labels?.notice ?? (() => {});
  const roots = labels?.roots ?? [];
  const limit = opts.timeoutMs ?? 300_000;
  let res;
  try {
    res = await run(argv, opts);
  } catch (err) {
    const e = /** @type {any} */ (err);
    if (!isDirectory(opts.cwd)) throw engineFailed(`cannot run ${label}: the working directory ${opts.cwd} does not exist`, 'check the root of the repository and of the checked tree');
    if (e && e.code === 'ENOENT') throw engineMissing(`cannot run ${label}: not found`, labels?.missing ?? `install ${label} or set its command in .square2/policy.json`);
    if (e && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw engineFailed(`${label} printed more than the output limit`, 'make the program print less');
    throw engineFailed(`${label} could not start (${systemCode(err)})`, 'check the tool runs on its own from the repository root');
  }
  if (res && typeof res === 'object' && res.cancelled === true) {
    throw engineFailed(`${label} was not started: its call was cancelled before a program started`, 'see the error of the run that cancelled it (an earlier target of the same check failed)');
  }
  if (res && typeof res === 'object' && res.timedOut === true) {
    noticeProgram(notice, label, res, roots);
    throw engineFailed(`${label} was stopped by ${res.signal ?? 'a signal'}: the time limit of ${limit / 1000} s ran out`, 'check the tool runs on its own from the repository root, or make it faster');
  }
  if (!res || typeof res !== 'object' || res.code === null || typeof res.code !== 'number') {
    const signal = res?.signal ?? 'a signal';
    if (res && typeof res === 'object') noticeProgram(notice, label, res, roots);
    throw engineFailed(`${label} was stopped by ${signal}`, 'check the tool runs on its own from the repository root and that nothing stops it');
  }
  return { code: res.code, stdout: typeof res.stdout === 'string' ? res.stdout : '', stderr: typeof res.stderr === 'string' ? res.stderr : '' };
}

export { NOTICE_LINES, NOTICE_WIDTH, PRINTED_NOTHING, SECRET_NOTICE, gitFailure, noticeGroup, noticeLines, noticeProgram, realRoot } from '../base/notices.mjs';

/** @returns {string} a fresh random token that marks the result line of a second program */
export function newToken() {
  return `square2-result-${randomBytes(16).toString('hex')}:`;
}

/**
 * @param {string} stdout
 * @param {string} token
 * @returns {string | null} the rest of the one line that starts with the token, or null when no line or more than one does
 */
export function tokenLine(stdout, token) {
  const lines = stdout.split('\n').filter((line) => line.startsWith(token));
  return lines.length === 1 ? /** @type {string} */ (lines[0]).slice(token.length).replace(/\r$/, '') : null;
}

/**
 * The context with `root` and `model.root` resolved to their real paths.
 * @template {{ root: string, model: { root: string } }} C
 * @param {C} ctx
 * @returns {C}
 */
export function absoluteContext(ctx) {
  return { ...ctx, root: realRoot(ctx.root), model: { ...ctx.model, root: realRoot(ctx.model.root) } };
}

/**
 * The targets with their roots resolved to their real paths.
 * @template {{ root: string }} T
 * @param {T[]} targets
 * @returns {T[]}
 */
export function absoluteTargets(targets) {
  return targets.map((t) => ({ ...t, root: realRoot(t.root) }));
}

/**
 * Read a file of the checked tree; a file that cannot be read is `S2-ENGINE-FAILED`.
 * @param {string} root
 * @param {string} path
 * @returns {string}
 */
export function readSource(root, path) {
  try {
    return readFileSync(join(root, path), 'utf8');
  } catch (err) {
    const e = /** @type {any} */ (err);
    throw engineFailed(`cannot read ${path}: ${e && typeof e.code === 'string' ? e.code : e instanceof Error ? e.message : 'unknown error'}`, 'make the file readable or exclude it from the scope of the guardrail');
  }
}

/**
 * Resolve a Node tool from the repository's own `node_modules/<pkg>`: read the
 * package's `bin` field and run that script with the current Node (no `.bin`
 * shims, so the same on every platform).
 * @param {string} repoRoot
 * @param {string} name bin name
 * @param {string} pkg npm package that provides it
 * @returns {string[]} argv prefix
 */
export function resolveNodeBin(repoRoot, name, pkg) {
  const missing = () => engineMissing(`${pkg} is not installed in the repository (node_modules/${pkg})`, `install ${pkg} as a dev dependency of the repository (for example \`pnpm add -D ${pkg}\`) and run the install step first`);
  const dir = join(repoRoot, 'node_modules', ...pkg.split('/'));
  let meta;
  try {
    meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch {
    throw missing();
  }
  const bin = meta && typeof meta === 'object' ? meta.bin : undefined;
  const rel = typeof bin === 'string' ? bin : bin && typeof bin === 'object' && typeof bin[name] === 'string' ? bin[name] : undefined;
  if (rel === undefined) throw missing();
  const script = join(dir, rel);
  if (!existsSync(script)) throw missing();
  return [process.execPath, script];
}

/**
 * The argv prefix of a Node tool: `ctx.resolveBin` when given, else the tool below the repository root.
 * @param {{ model: { root: string }, resolveBin?: (name: string, pkg: string) => string[] }} ctx
 * @param {string} name
 * @param {string} pkg
 * @returns {string[]}
 */
export function nodeBin(ctx, name, pkg) {
  return ctx.resolveBin ? ctx.resolveBin(name, pkg) : resolveNodeBin(ctx.model.root, name, pkg);
}

/** @type {WeakMap<Run, Map<string, Promise<string>>>} */
const versionCache = new WeakMap();

/**
 * `<argv> --version`, first line, cached for each runner and argv; `unknown` when it does not exit 0
 * or prints nothing.
 * @param {Run} run
 * @param {string[]} argv
 * @param {string} cwd
 * @param {StartLabels} labels
 * @returns {Promise<string>}
 */
export function toolVersion(run, argv, cwd, labels) {
  let cache = versionCache.get(run);
  if (!cache) versionCache.set(run, (cache = new Map()));
  const key = JSON.stringify(argv);
  let p = cache.get(key);
  if (!p) {
    const own = cache;
    p = start(run, [...argv, '--version'], { cwd }, labels).then((r) => (r.code === 0 ? r.stdout.trim().split('\n')[0] || 'unknown' : 'unknown'));
    own.set(key, p);
    p.catch(() => own.delete(key));
  }
  return p;
}

/**
 * Walk a directory, skipping `.git` and `node_modules`. Broken and cyclic
 * symbolic links are skipped with a warning.
 * @param {string} root
 * @param {(message: string) => void} [warn]
 * @returns {string[]} sorted root-relative POSIX paths
 */
export function walkFiles(root, warn = () => {}) {
  /** @type {string[]} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @param {string} dir */
  const walk = (dir) => {
    let real;
    try {
      real = realpathSync(dir);
    } catch {
      return;
    }
    if (seen.has(real)) {
      warn(`skipped symlink cycle at ${relative(root, dir).replace(/\\/g, '/') || '.'}`);
      return;
    }
    seen.add(real);
    for (const name of readdirSync(dir).sort()) {
      if (name === '.git' || name === 'node_modules') continue;
      const full = join(dir, name);
      let st;
      try {
        st = lstatSync(full);
        if (st.isSymbolicLink()) st = statSync(full);
      } catch {
        warn(`skipped broken symlink ${toPosixPath(relative(root, full))}`);
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(toPosixPath(relative(root, full)));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/**
 * The files of a fixture tree: always a walk.
 * @param {string} root
 * @param {(message: string) => void} [warn]
 * @returns {Promise<string[]>}
 */
export async function fixtureFiles(root, warn = () => {}) {
  return walkFiles(root, warn);
}

export const DEFAULT_EXCLUDES = Object.freeze(['.git/**', 'node_modules/**', '**/node_modules/**', '.square2/**']);

/**
 * The globs that no engine reads: the defaults, `policy.generated`, and the vendored copy.
 * @param {{ policy: Record<string, any> }} model
 * @returns {string[]}
 */
export function excludesOf(model) {
  const policy = model.policy ?? {};
  const generated = Array.isArray(policy.generated) ? policy.generated.filter((g) => typeof g === 'string') : [];
  const vendored = typeof policy.vendored_path === 'string' && policy.vendored_path !== '' ? [`${policy.vendored_path}/**`] : [];
  return [...DEFAULT_EXCLUDES, ...generated, ...vendored];
}

/**
 * @param {Guardrail} guardrail
 * @returns {Record<string, any>} the engine options of the guardrail
 */
export function optionsOf(guardrail) {
  const check = guardrail.check;
  if (check && 'engine' in check && check.options && typeof check.options === 'object') return check.options;
  return {};
}

/**
 * @param {{ scope?: string[], exclude?: string[] }} guardrail
 * @param {string[]} extraExcludes global excludes (generated paths, vendored copy)
 * @returns {(path: string) => boolean}
 */
export function ruleSelector(guardrail, extraExcludes) {
  const scope = guardrail.scope ?? [];
  const excludes = [...(guardrail.exclude ?? []), ...extraExcludes];
  return (path) => matchAny(path, scope) && !matchAny(path, excludes);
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
 * Where a fixture file is presented to a linter: inside the guardrail's scope, so the globs of the
 * repository's configuration apply even when the fixtures live outside the repository. For each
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
 * Static directory prefix of each glob (up to the first segment that is a pattern), deduplicated.
 * @param {string[]} globs
 * @returns {string[]}
 */
export function globRoots(globs) {
  const roots = new Set();
  for (const g of globs) {
    const segs = [];
    for (const s of g.split('/')) {
      if (isPattern(s)) break;
      segs.push(s);
    }
    roots.add(segs.length === 0 ? '.' : segs.join('/'));
  }
  const list = [...roots].sort();
  if (list.includes('.')) return ['.'];
  return list.filter((r) => !list.some((o) => o !== r && r.startsWith(o + '/')));
}

/** @type {Map<string, string>} */
const realCache = new Map();

/**
 * @param {string} p
 * @returns {string}
 */
function real(p) {
  let r = realCache.get(p);
  if (r === undefined) {
    try {
      r = realpathSync.native(p);
    } catch {
      r = p;
    }
    realCache.set(p, r);
  }
  return r;
}

/**
 * Make an engine-reported path relative to `root`. An absolute path (POSIX, or a Windows drive or
 * UNC path on win32) is first taken relative to the root as it is written, so a link inside the
 * tree keeps its own name; only when that leaves the root are the root and the directory of the
 * path compared after realpath, so `/var` and `/private/var` style aliases do not matter. The result may start with `..` when the
 * file is outside `root`.
 * @param {string} root
 * @param {string} reported
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function relativeToRoot(root, reported, platform = process.platform) {
  const path = platform === 'win32' ? win32 : { relative, isAbsolute };
  const abs = path.isAbsolute(reported);
  if (!abs) return reported.replace(/\\/g, '/');
  /** @param {string} rel */
  const posixOf = (rel) => (platform === 'win32' ? rel.split(win32.sep).join(posix.sep) : rel.replace(/\\/g, '/'));
  const written = posixOf(path.relative(root, reported));
  if (written !== '..' && !written.startsWith('../') && !path.isAbsolute(written)) return written;
  const resolved = platform === 'win32' ? win32.join(real(win32.dirname(reported)), win32.basename(reported)) : join(real(dirname(reported)), basename(reported));
  return posixOf(path.relative(real(root), resolved));
}

