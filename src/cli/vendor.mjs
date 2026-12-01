import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ToolError, formatDiagnostic } from '../base/diagnostics.mjs';
import { GitError, git } from '../base/git.mjs';
import { isOsError, onInterrupt } from '../base/process.mjs';
import { toolTreeSha256 } from '../base/tool-tree.mjs';
import { parseJson } from '../model/evidence.mjs';
import { MODEL_FILES, formatModelFile } from '../model/load.mjs';

/** What `vendor` copies from the source of the tool. */
export const VENDORED = Object.freeze(['bin', 'src', 'schemas', 'prompts', 'templates', 'LICENSE']);
/** Written into every vendored copy; its presence makes the lock mandatory. */
export const MARKER = '.square2-vendored';

const TAMPERED = 'S2-VENDOR';
const TAMPER_INSTEAD = 'never edit the vendored copy or its lock; run square2 vendor --from <source> --ref <rev> again to replace both';
const VENDOR_INSTEAD = 'pass --from <path or git url> and --ref <tag or commit> of a release of the tool';
const VERSION_LINE = /^export const VERSION = '([^'\\\n]+)';$/m;

/**
 * @typedef {{ status: 'ok' | 'not-vendored' } | { status: 'tampered', line: string }} VendorCheck
 */

/**
 * @param {string} path
 * @returns {unknown} the parsed JSON document, null when the file does not exist, undefined when it cannot be read or parsed
 */
function readJson(path) {
  /** @type {string} */
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    return /** @type {any} */ (err)?.code === 'ENOENT' ? null : undefined;
  }
  const parsed = parseJson(text);
  return parsed.error ? undefined : parsed.doc;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} path
 * @returns {boolean} whether the path is a normalised repository path outside `.git` and `.square2`
 */
function isRepositoryPath(path) {
  if (path === '' || path.includes('\\') || isAbsolute(path)) return false;
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return false;
  const first = /** @type {string} */ (parts[0]).toLowerCase();
  return first !== '.git' && first !== '.square2';
}

/**
 * Look at every part of a repository path from the root on, without following a link.
 * @param {string} root
 * @param {string} path a normalised repository path
 * @returns {string | null} why a part is a symbolic link, no directory or cannot be read; null when
 * every existing part is a directory (the rest may be missing)
 */
function pathProblem(root, path) {
  const parts = path.split('/');
  let at = root;
  for (let i = 0; i < parts.length; i++) {
    at = join(at, /** @type {string} */ (parts[i]));
    const shown = parts.slice(0, i + 1).join('/');
    /** @type {import('node:fs').Stats} */
    let st;
    try {
      st = lstatSync(at);
    } catch (err) {
      if (!isOsError(err)) throw err;
      if (err.code === 'ENOENT') return null;
      return `${shown} cannot be read (${err.code})`;
    }
    if (st.isSymbolicLink()) return `${shown} is a symbolic link`;
    if (!st.isDirectory()) return `${shown} is no directory`;
  }
  return null;
}

/**
 * The vendored path that `.square2/policy.json` names: a text, null when it names none or cannot be read.
 * @param {string} dir the directory `.square2`
 * @returns {string | null}
 */
function declaredPath(dir) {
  const policy = readJson(join(dir, 'policy.json'));
  if (!isRecord(policy)) return null;
  const v = policy.vendored_path;
  return typeof v === 'string' ? v : null;
}

/**
 * @param {string} dir the directory `.square2`
 * @returns {{ version: string, commit: string, tree_sha256: string } | 'invalid' | null}
 */
function readLock(dir) {
  const lock = readJson(join(dir, 'lock.json'));
  if (lock === null) return null;
  if (!isRecord(lock) || typeof lock.version !== 'string' || typeof lock.commit !== 'string' || typeof lock.tree_sha256 !== 'string') return 'invalid';
  return { version: lock.version, commit: lock.commit, tree_sha256: lock.tree_sha256 };
}

/**
 * @param {string} path
 * @returns {string | null}
 */
function realOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * The check of a vendored copy against its lock. It is mandatory when `.square2/policy.json` names
 * a `vendored_path`, when `.square2/lock.json` exists, or when the running copy carries the vendor
 * marker. Then the lock must hold `version`, `commit` and `tree_sha256`, the policy must name a
 * normalised `vendored_path` (the running copy, when it carries the marker), and the tree hash of
 * that directory must equal the lock. This detects an edit of the vendored copy; a committer can
 * always change the model, and the judge compares that with the base.
 * @param {{ root: string, dir: string }} repo
 * @param {string} toolRoot the directory of the running copy of the tool
 * @returns {VendorCheck}
 */
export function verifyVendor(repo, toolRoot) {
  const marker = existsSync(join(toolRoot, MARKER));
  const lock = readLock(repo.dir);
  const declared = declaredPath(repo.dir);
  if (!marker && lock === null && declared === null) return { status: 'not-vendored' };
  /** @param {string} why */
  const tampered = (why) => ({ status: /** @type {const} */ ('tampered'), line: formatDiagnostic(TAMPERED, why, TAMPER_INSTEAD) });
  if (lock === null) return tampered(`${marker ? 'this runner is a vendored copy' : `.square2/policy.json names the vendored path ${declared}`} but ${MODEL_FILES.lock} is missing`);
  if (lock === 'invalid') return tampered(`${MODEL_FILES.lock} is unreadable or lacks version, commit and tree_sha256`);
  if (declared === null) return tampered(`${MODEL_FILES.lock} exists, but .square2/policy.json names no vendored_path`);
  if (!isRepositoryPath(declared)) return tampered(`.square2/policy.json names the vendored path ${JSON.stringify(declared)}, which is not a normalised repository path`);
  const problem = pathProblem(repo.root, declared);
  if (problem !== null) return tampered(`the vendored path ${declared} is not a plain directory of the repository: ${problem}`);
  if (marker) {
    const root = realOrNull(repo.root);
    const here = realOrNull(toolRoot);
    const rel = root === null || here === null ? null : relative(root, here).split('\\').join('/');
    const inside = rel !== null && rel !== '' && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
    if (!inside || rel !== declared) return tampered(`.square2/policy.json names ${declared}, but this runner is ${inside ? rel : 'outside the repository'}`);
  }
  const target = join(repo.root, declared);
  if (!existsSync(target)) return tampered(`${declared}, the vendored path of .square2/policy.json, does not exist`);
  /** @type {string} */
  let actual;
  try {
    actual = toolTreeSha256(target);
  } catch (err) {
    if (err instanceof ToolError) return tampered(`${declared}: ${err.message}`);
    throw err;
  }
  if (actual !== lock.tree_sha256) return tampered(`${declared} tree_sha256 ${actual} does not match ${MODEL_FILES.lock} ${lock.tree_sha256}`);
  return { status: 'ok' };
}

/**
 * @param {string} p
 * @returns {boolean}
 */
function isLink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * @param {string} dir
 * @param {string} path
 * @returns {boolean} whether path is dir or lies below it
 */
function within(dir, path) {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * @typedef {object} CopyScope
 * @property {string} source the real path of the checkout of the source
 * @property {string} gitDir the real path of its .git
 * @property {Set<string>} above the real paths of the directories on the way to the entry
 */

/**
 * Copy a file or a directory tree, with every symbolic link replaced by the file it points to. A
 * link whose real target lies outside the checkout of the source or inside its .git, a link that
 * leads back to a directory above it, a dangling link and a special file are `[S2-VENDOR]`.
 * @param {string} from
 * @param {string} to
 * @param {string} label the path inside the source, for messages
 * @param {CopyScope} scope
 */
function copyDereferenced(from, to, label, scope) {
  const fail = (/** @type {string} */ why) => new ToolError('S2-VENDOR', `cannot copy ${label}: ${why}`, 'remove the link or the special file from the source of the tool');
  /** @type {string} */
  let real;
  try {
    real = lstatSync(from).isSymbolicLink() ? realpathSync(from) : from;
  } catch {
    throw fail('a dangling symbolic link');
  }
  if (real !== from && (!within(scope.source, real) || within(scope.gitDir, real))) throw fail('a symbolic link that leaves the source of the tool');
  /** @type {import('node:fs').Stats} */
  let st;
  try {
    st = statSync(real);
  } catch {
    throw fail('a dangling symbolic link');
  }
  if (st.isDirectory()) {
    const dir = realpathSync(real);
    if (scope.above.has(dir)) throw fail('a symbolic link that leads back to a directory above it');
    scope.above.add(dir);
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(real).sort()) copyDereferenced(join(real, name), join(to, name), `${label}/${name}`, scope);
    scope.above.delete(dir);
  } else if (st.isFile()) {
    writeFileSync(to, readFileSync(real), { mode: st.mode & 0o777 });
  } else {
    throw fail('it is no regular file');
  }
}

/**
 * Write a file whole: a temporary file in the same directory, then a rename.
 * @param {string} path
 * @param {string} text
 */
function writeWhole(path, text) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/**
 * @param {string} copy the staged copy of the tool
 * @returns {string} the version that it names in src/base/version.mjs
 */
function versionOf(copy) {
  /** @type {string} */
  let text;
  try {
    text = readFileSync(join(copy, 'src', 'base', 'version.mjs'), 'utf8');
  } catch {
    throw new ToolError('S2-VENDOR', 'the source names no version (src/base/version.mjs is missing)', VENDOR_INSTEAD);
  }
  const m = VERSION_LINE.exec(text);
  if (!m) throw new ToolError('S2-VENDOR', 'the source names no version in src/base/version.mjs', VENDOR_INSTEAD);
  return /** @type {string} */ (m[1]);
}

/**
 * Copy `bin`, `src`, `schemas`, `prompts`, `templates` and the licence of `<from>` at `<ref>` into
 * the vendored path that `.square2/policy.json` of the repository names (links replaced by their
 * files), add the vendor marker, and write `.square2/lock.json` with the version of the copied tool,
 * the commit and the tree hash of the copy.
 * @param {{ root: string, cwd: string, from: string, ref: string }} input
 * @returns {Promise<{ lock: { version: string, commit: string, tree_sha256: string }, path: string, lines: string[], notices: string[] }>}
 */
export async function vendor(input) {
  if (input.ref.trim() === '' || input.ref.startsWith('-')) throw new ToolError('S2-USAGE', `the revision ${JSON.stringify(input.ref)} is no tag or commit`, VENDOR_INSTEAD);
  if (input.from.trim() === '' || input.from.startsWith('-')) throw new ToolError('S2-USAGE', `the source ${JSON.stringify(input.from)} is no path or git url`, VENDOR_INSTEAD);
  const dir = join(input.root, '.square2');
  const policy = readJson(join(dir, 'policy.json'));
  if (!isRecord(policy)) {
    throw new ToolError('S2-MODEL', `${policy === null ? '.square2/policy.json is missing' : '.square2/policy.json cannot be read as JSON'}, so the vendored path is unknown`, 'write .square2/policy.json with vendored_path, then vendor again');
  }
  const into = policy.vendored_path;
  if (typeof into !== 'string') throw new ToolError('S2-USAGE', '.square2/policy.json names no vendored_path, so this repository does not vendor the tool', 'set vendored_path in .square2/policy.json, for example tools/square2');
  if (!isRepositoryPath(into)) throw new ToolError('S2-MODEL', `.square2/policy.json names the vendored path ${JSON.stringify(into)}, which is not a normalised repository path outside .git and .square2`, 'name a directory of the repository, for example tools/square2');
  const problem = pathProblem(input.root, into);
  if (problem !== null) throw new ToolError('S2-VENDOR', `the vendored path ${into} is not a plain directory of the repository: ${problem}; nothing was written`, 'replace the link or file on the way by a directory of the repository, or name another vendored_path');
  const target = join(input.root, into);
  const entries = topEntries(target, into);
  if (entries.length > 0 && !entries.includes(MARKER)) throw new ToolError('S2-VENDOR', `${into} holds files and no earlier copy of the tool (no ${MARKER}); nothing was removed`, 'move the files out of the vendored path, or name another vendored_path');
  const own = new Set([...VENDORED, MARKER]);
  const others = entries.filter((n) => !own.has(n));
  if (others.length > 0) throw new ToolError('S2-VENDOR', `${into} holds entries that vendor does not write (${others.slice(0, 5).join(', ')}${others.length > 5 ? ', ...' : ''}); nothing was removed`, 'move these entries out of the vendored path, or name another vendored_path');
  const isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(input.from) || /^[^/\s]+@[^:\s]+:/.test(input.from);
  const source = isUrl || isAbsolute(input.from) ? input.from : resolve(input.cwd, input.from);
  const tmp = mkdtempSync(join(tmpdir(), 'square2-vendor-'));
  const staging = stagingNames(target);
  const guard = onInterrupt(() => {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(staging.fresh, { recursive: true, force: true });
  });
  try {
    const clone = join(tmp, 'src');
    try {
      await git(tmp, ['clone', '--quiet', '--no-checkout', '--', source, clone]);
    } catch (err) {
      if (err instanceof GitError) throw new ToolError('S2-VENDOR', 'cannot clone the source', VENDOR_INSTEAD);
      throw err;
    }
    try {
      await git(clone, ['checkout', '--quiet', '--detach', input.ref]);
    } catch (err) {
      if (err instanceof GitError) throw new ToolError('S2-VENDOR', `the source has no revision ${JSON.stringify(input.ref)}`, VENDOR_INSTEAD);
      throw err;
    }
    const commit = (await git(clone, ['rev-parse', 'HEAD'])).trim();
    for (const required of ['bin', 'src']) {
      if (!existsSync(join(clone, required))) throw new ToolError('S2-VENDOR', `the source at ${JSON.stringify(input.ref)} has no ${required}/`, VENDOR_INSTEAD);
    }
    const { lock, notices } = install({ root: input.root, clone, target, staging, lockPath: join(input.root, MODEL_FILES.lock) }, commit);
    return { lock, path: into, lines: [`vendored ${lock.version} (${commit}) into ${into}`, `tree_sha256 ${lock.tree_sha256}`], notices };
  } finally {
    await guard.finish();
  }
}

/**
 * @param {string} target
 * @param {string} shown the vendored path as the policy names it
 * @returns {string[]} the entries at the top of the target, sorted; none when it does not exist
 */
function topEntries(target, shown) {
  try {
    return readdirSync(target).sort();
  } catch (err) {
    if (!isOsError(err)) throw err;
    if (err.code === 'ENOENT') return [];
    throw new ToolError('S2-VENDOR', `the vendored path ${shown} cannot be read (${err.code}); nothing was removed`, 'make the vendored path readable, or name another vendored_path');
  }
}

/**
 * @param {string} target
 * @returns {{ fresh: string, old: string, pattern: RegExp }} the staging directory and the place of
 * the old copy of one run, and the pattern of both names of any run
 */
function stagingNames(target) {
  const id = randomUUID();
  const name = basename(target);
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    fresh: join(dirname(target), `.${name}.new-${id}`),
    old: join(dirname(target), `.${name}.old-${id}`),
    pattern: new RegExp(`^\\.${quoted}\\.(?:new|old)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`),
  };
}

/**
 * Make the new copy complete in the staging directory beside the target, take its hash there, put
 * it in the place of the old copy, then write the lock whole: the written lock is the point of no
 * return. Before it, a failure moves everything back; the line says that the old copy and the old
 * lock stay only when that worked, and else names the directory that holds the old copy. After it,
 * the old copy and the left-overs of earlier runs beside the target are removed; what cannot be
 * removed is a notice.
 * @param {{ root: string, clone: string, target: string, staging: { fresh: string, old: string, pattern: RegExp }, lockPath: string }} at
 * @param {string} commit
 * @returns {{ lock: { version: string, commit: string, tree_sha256: string }, notices: string[] }}
 */
function install(at, commit) {
  const { root, clone, target, lockPath } = at;
  const { fresh, old, pattern } = at.staging;
  const parent = dirname(target);
  const shown = (/** @type {string} */ p) => relative(root, p).split(sep).join('/');
  /** @type {string[]} */
  const made = [];
  let moved = false;
  let placed = false;
  /** @type {{ version: string, commit: string, tree_sha256: string }} */
  let lock;
  try {
    for (let dir = parent; dir !== root && !existsSync(dir); dir = dirname(dir)) made.unshift(dir);
    for (const dir of made) mkdirSync(dir);
    mkdirSync(fresh);
    const checkout = realpathSync(clone);
    const scope = { source: checkout, gitDir: join(checkout, '.git'), above: new Set([checkout]) };
    for (const name of VENDORED) {
      const p = join(clone, name);
      if (existsSync(p) || isLink(p)) copyDereferenced(p, join(fresh, name), name, scope);
    }
    writeFileSync(join(fresh, MARKER), 'Vendored by square2 vendor. Do not edit: .square2/lock.json pins this tree.\n');
    lock = { version: versionOf(fresh), commit, tree_sha256: toolTreeSha256(fresh) };
    if (existsSync(target)) {
      renameSync(target, old);
      moved = true;
    }
    renameSync(fresh, target);
    placed = true;
    writeWhole(lockPath, formatModelFile(lock));
  } catch (err) {
    let newStays = false;
    let oldAway = false;
    try {
      if (placed) renameSync(target, fresh);
    } catch (back) {
      if (!isOsError(back)) throw back;
      newStays = true;
    }
    if (moved) {
      try {
        if (!newStays) renameSync(old, target);
      } catch (back) {
        if (!isOsError(back)) throw back;
        oldAway = true;
      }
      if (newStays) oldAway = true;
    }
    try {
      rmSync(fresh, { recursive: true, force: true });
      if (!newStays && !oldAway) for (const dir of [...made].reverse()) rmdirSync(dir);
    } catch (gone) {
      if (!isOsError(gone)) throw gone;
    }
    const code = isOsError(err) ? err.code : null;
    const why = `cannot write the copy of the tool or its lock${code ? ` (${code})` : ''}, and the way back failed too`;
    if (newStays && oldAway) throw new ToolError('S2-VENDOR', `${why}: the new copy stays in ${shown(target)} without its lock, and the old copy is in ${shown(old)}`, 'vendor again');
    if (newStays) throw new ToolError('S2-VENDOR', `${why}: the new copy stays in ${shown(target)} without its lock`, 'vendor again');
    if (oldAway) throw new ToolError('S2-VENDOR', `${why}: the old copy is in ${shown(old)}`, `move ${shown(old)} back to ${shown(target)}, or vendor again`);
    if (code !== null) throw new ToolError('S2-VENDOR', `cannot write the copy of the tool or its lock (${code}); the old copy and the old lock stay`, 'make the vendored path and .square2 writable, and vendor again');
    throw err;
  }
  /** @type {string[]} */
  const notices = [];
  /** @param {string} dir */
  const sweep = (dir) => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      if (!isOsError(err)) throw err;
      notices.push(`notice: ${shown(dir)} could not be removed (${err.code}); delete it by hand`);
    }
  };
  if (moved) sweep(old);
  /** @type {string[]} */
  let names = [];
  try {
    names = readdirSync(parent);
  } catch (err) {
    if (!isOsError(err)) throw err;
  }
  for (const name of names.sort()) if (pattern.test(name) && join(parent, name) !== old) sweep(join(parent, name));
  return { lock, notices };
}
