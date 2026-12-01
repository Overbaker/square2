import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from 'node:path';
import { ToolError } from '../base/diagnostics.mjs';
import { toPosixPath } from '../base/fingerprint.mjs';
import { isPattern, matchAny } from '../base/glob.mjs';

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
 * How a start names its program in a diagnostic.
 * @typedef {object} StartLabels
 * @property {string} [label] the program as a diagnostic names it; the first argument by default
 * @property {string} [missing] the fix when the program does not exist
 */

/**
 * Start a program through `run`. A program that does not exist is `S2-ENGINE-MISSING`; one that cannot
 * start or is stopped by a signal or the time limit is `S2-ENGINE-FAILED`. A stop counts as one by the
 * time limit when the result says `timedOut`.
 * @param {Run} run
 * @param {string[]} argv
 * @param {RunOptions} opts
 * @param {StartLabels} [labels]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export async function start(run, argv, opts, labels = {}) {
  const label = labels.label ?? argv[0];
  const limit = opts.timeoutMs ?? 300_000;
  let res;
  try {
    res = await run(argv, opts);
  } catch (err) {
    const e = /** @type {any} */ (err);
    if (!isDirectory(opts.cwd)) throw engineFailed(`cannot run ${label}: the working directory ${opts.cwd} does not exist`, 'check the root of the repository and of the checked tree');
    if (e && e.code === 'ENOENT') throw engineMissing(`cannot run ${argv[0]}: not found`, labels.missing ?? `install ${argv[0]} or set its command in .square2/policy.json`);
    throw engineFailed(`${label} failed: ${e instanceof Error ? e.message : String(e)}`, 'check the tool runs on its own from the repository root');
  }
  if (res && typeof res === 'object' && res.timedOut === true) {
    throw engineFailed(`${label} was stopped by ${res.signal ?? 'a signal'}: the time limit of ${limit / 1000} s ran out`, 'check the tool runs on its own from the repository root, or make it faster');
  }
  if (!res || typeof res !== 'object' || res.code === null || typeof res.code !== 'number') {
    const signal = res?.signal ?? 'a signal';
    throw engineFailed(`${label} was stopped by ${signal}`, 'check the tool runs on its own from the repository root and that nothing stops it');
  }
  return { code: res.code, stdout: typeof res.stdout === 'string' ? res.stdout : '', stderr: typeof res.stderr === 'string' ? res.stderr : '' };
}

/**
 * @param {string} path
 * @returns {boolean}
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The line of a program's standard error that says what went wrong: the first error line, without the
 * source locations, stack frames and markers of Node.
 * @param {string} stderr
 * @returns {string}
 */
export function errorLine(stderr) {
  const lines = stderr.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !/^node:[\w/.-]+:\d+$/.test(l) && !/^at\s/.test(l) && !/^\^+$/.test(l) && !/^file:\/\/\S+:\d+$/.test(l) && !/^Node\.js v\d/.test(l));
  return lines.find((l) => /^[\w.]*(?:Error|Exception)\b/.test(l)) ?? lines[0] ?? '';
}

/**
 * @returns {string} a fresh random token that marks the result line of a second program
 */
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
 * @param {string} path
 * @returns {string} the real path when it exists, else the absolute path
 */
export function realRoot(path) {
  const abs = resolve(path);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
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
 * `<argv> --version`, first line, cached for each runner and argv.
 * @param {Run} run
 * @param {string[]} argv
 * @param {string} cwd
 * @returns {Promise<string>}
 */
export function toolVersion(run, argv, cwd) {
  let cache = versionCache.get(run);
  if (!cache) versionCache.set(run, (cache = new Map()));
  const key = JSON.stringify(argv);
  let p = cache.get(key);
  if (!p) {
    const own = cache;
    p = start(run, [...argv, '--version'], { cwd }).then((r) => r.stdout.trim().split('\n')[0] || 'unknown');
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

/**
 * @param {string} root
 * @param {string} path
 * @returns {string}
 */
export function readText(root, path) {
  return readFileSync(join(root, path), 'utf8');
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

