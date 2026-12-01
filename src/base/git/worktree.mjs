import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ToolError } from '../diagnostics.mjs';
import { GitError, git, runGit } from '../git.mjs';
import { isOsError, onInterrupt } from '../process.mjs';

/** What every message shows instead of the temporary directory of a replay. */
export const WORKTREE_LABEL = '<replay worktree>';

/** The most days that `commitsSince` callers may ask for. */
export const MAX_SINCE_DAYS = 3650;

/**
 * @param {string} rev
 * @returns {string}
 */
function checkedRev(rev) {
  if (typeof rev !== 'string' || rev === '' || rev.startsWith('-')) throw new GitError(`invalid revision ${JSON.stringify(rev)}`, { code: null, stderr: '' });
  return rev;
}

/**
 * The full id of the commit that `rev` names in the repository at `root`, or null.
 * @param {string} root
 * @param {string} rev
 * @returns {Promise<string | null>}
 */
export async function resolveCommit(root, rev) {
  if (typeof rev !== 'string' || rev === '' || rev.startsWith('-')) return null;
  const r = await runGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

/**
 * The first-parent commits of HEAD whose committer date lies from `since` up to `until`, oldest
 * first.
 * @param {string} root
 * @param {Date} since
 * @param {Date} until
 * @returns {Promise<string[]>}
 */
export async function commitsSince(root, since, until) {
  const out = await git(root, ['rev-list', '--first-parent', '--reverse', `--since=${since.toISOString()}`, `--until=${until.toISOString()}`, 'HEAD']);
  return out.split('\n').filter((l) => l !== '');
}

/**
 * Add a detached worktree of `commit` at `dir` (which must not exist yet).
 * @param {string} root
 * @param {string} dir
 * @param {string} commit
 */
export async function addWorktree(root, dir, commit) {
  await git(root, ['worktree', 'add', '--detach', '--quiet', '--end-of-options', resolve(dir), checkedRev(commit)]);
}

/** @typedef {(dir: string) => void} RemoveTree */

/** @type {RemoveTree} */
const removeAll = (dir) => rmSync(dir, { recursive: true, force: true });

/**
 * Add the owner write and search bits to every directory below `dir` (links are not followed).
 * An error of the operating system is passed over.
 * @param {string} dir
 */
function makeWritable(dir) {
  /** @type {string[]} */
  const stack = [dir];
  while (stack.length > 0) {
    const at = /** @type {string} */ (stack.pop());
    try {
      const st = lstatSync(at);
      if (!st.isDirectory()) continue;
      chmodSync(at, (st.mode & 0o7777) | 0o700);
      for (const name of readdirSync(at)) stack.push(join(at, name));
    } catch (err) {
      if (!isOsError(err)) throw err;
    }
  }
}

/**
 * Remove a directory with all it holds; when that fails, make every directory below it writable
 * and try once more.
 * @param {string} dir
 * @param {RemoveTree} [remove]
 * @returns {string | null} the code of the error when something is left, else null
 */
export function removeTree(dir, remove = removeAll) {
  try {
    remove(dir);
    return null;
  } catch (err) {
    if (!isOsError(err)) throw err;
  }
  makeWritable(dir);
  try {
    remove(dir);
    return null;
  } catch (err) {
    if (!isOsError(err)) throw err;
    return err.code;
  }
}

/**
 * Remove the worktree at `dir` (relative to the current directory) with whatever it holds, and
 * prune the records of worktrees whose directory is gone. A failing git or removal is not thrown.
 * @param {string} root
 * @param {string} dir
 * @returns {Promise<string | null>} the code of the error when something is left, else null
 */
export async function removeWorktree(root, dir) {
  const abs = resolve(dir);
  await quietGit(root, ['worktree', 'remove', '--force', '--force', '--end-of-options', abs]);
  const left = removeTree(abs);
  await quietGit(root, ['worktree', 'prune']);
  return left;
}

/**
 * Run git and pass over a GitError.
 * @param {string} root
 * @param {string[]} args
 */
async function quietGit(root, args) {
  try {
    await runGit(root, args);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
  }
}

/**
 * Move a worktree to `commit`: drop what the index and the tree hold beyond HEAD, check out the
 * commit detached and forced, and delete every untracked and ignored file.
 * @param {string} tree
 * @param {string} commit
 */
export async function checkoutDetached(tree, commit) {
  await git(tree, ['reset', '--quiet', '--hard']);
  await git(tree, ['checkout', '--quiet', '--detach', '--force', checkedRev(commit)]);
  await git(tree, ['clean', '-ffdxq']);
}

/**
 * Stage the paths in the worktree's own index, also when an ignore rule matches them.
 * @param {string} tree
 * @param {readonly string[]} paths repository-relative
 */
export async function stageForce(tree, paths) {
  if (paths.length === 0) return;
  await git(tree, ['add', '--force', '--', ...paths.map((p) => `:(literal)${p}`)]);
}

/**
 * Mirror one `node_modules` directory of the checkout: a scope directory is mirrored one level
 * down; a link is resolved against its place in the checkout: a real target inside a
 * `node_modules` directory of the checkout is linked to that real path, a real target elsewhere
 * inside the checkout (a package of a workspace) is linked to the same relative path inside the
 * worktree, and a target outside the checkout is left out; every other entry becomes a link to the
 * original.
 * @param {string} from a real directory inside the checkout
 * @param {string} to
 * @param {string} checkout the real path of the checkout
 * @param {string} tree the worktree
 * @param {number} depth
 */
function mirrorDir(from, to, checkout, tree, depth) {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(to, name);
    if (exists(dst)) continue;
    const st = lstatSync(src);
    if (st.isSymbolicLink()) {
      const target = realOrNull(src);
      if (target === null || !inside(target, checkout)) continue;
      const rel = relative(checkout, target);
      if (rel.split(sep).includes('node_modules')) symlinkSync(target, dst);
      else symlinkSync(relative(dirname(dst), join(tree, rel)), dst);
    } else if (st.isDirectory() && name.startsWith('@') && depth === 0) mirrorDir(src, dst, checkout, tree, depth + 1);
    else symlinkSync(src, dst);
  }
}

/**
 * @param {string} p
 * @returns {string | null} the real path, or null when it does not resolve
 */
function realOrNull(p) {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * @param {string} p
 * @returns {boolean} whether something is at the path, a broken link included
 */
function exists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} p
 * @returns {boolean} whether the path itself is a directory (a link is not)
 */
function isRealDir(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Make the installed packages of the main checkout visible in a worktree: for the root and every
 * directory with a tracked package.json whose counterpart in the main checkout has a
 * `node_modules` directory (no link) inside the checkout, mirror it with links. A link inside it
 * is followed only to a target inside the checkout; one that leaves the checkout is left out. The
 * links point into the main checkout, so a program that runs in the worktree can write through
 * them into the real `node_modules`, and no status snapshot sees it: link them only for a check
 * that needs the packages. An error of the operating system is `[S2-TOOL]`.
 * @param {string} mainRoot
 * @param {string} tree
 * @returns {Promise<number>} the number of mirrored directories
 */
export async function mirrorNodeModules(mainRoot, tree) {
  const checkout = realpathSync(mainRoot);
  const listed = await git(tree, ['ls-files', '-z']);
  const dirs = new Set(['.']);
  for (const p of listed.split('\0')) {
    if (p !== 'package.json' && !p.endsWith('/package.json')) continue;
    if (p.split('/').includes('node_modules')) continue;
    dirs.add(p === 'package.json' ? '.' : dirname(p));
  }
  let n = 0;
  for (const d of [...dirs].sort()) {
    const from = join(checkout, d, 'node_modules');
    const to = join(tree, d, 'node_modules');
    if (!isRealDir(from) || !isRealDir(join(tree, d)) || exists(to)) continue;
    if (realOrNull(from) !== from) continue;
    try {
      mirrorDir(from, to, checkout, tree, 0);
    } catch (err) {
      if (!isOsError(err)) throw err;
      throw new ToolError('S2-TOOL', `cannot link the packages of ${d === '.' ? '' : `${d}/`}node_modules into the replay worktree (${err.code})`, 'make node_modules of the checkout readable, or remove what is in the way');
    }
    n++;
  }
  return n;
}

/**
 * @param {string} dir
 * @param {string} root
 * @returns {boolean} whether `dir` lies inside `root` (or is it)
 */
function inside(dir, root) {
  const rel = relative(root, dir);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The text with `path` replaced by `label` where it stands as a whole path: at the start of the
 * text or after white space, a quote, a bracket, `=`, `:` or `file://`, and before a slash, a
 * closing mark, white space or the end. Inside another path it stays.
 * @param {string} text
 * @param {string} path
 * @param {string} label
 * @returns {string}
 */
export function replacePath(text, path, label) {
  if (path === '') return text;
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<=^|[\\s"'\`(\\[{<=:]|file://)${escaped}(?=[/\\s"'\`)\\]}>,;:]|$)`, 'g');
  return text.replace(pattern, () => label);
}

/**
 * @param {string} text
 * @param {readonly string[]} paths longest first
 * @returns {string} the text with every path replaced by WORKTREE_LABEL (see replacePath)
 */
export function hidePaths(text, paths) {
  let out = text;
  for (const p of paths) out = replacePath(out, p, WORKTREE_LABEL);
  return out;
}

/**
 * The error with the paths replaced in its texts: a GitError or a ToolError (with its lines).
 * Any other error is given back as it is.
 * @param {unknown} err
 * @param {readonly string[]} paths
 * @returns {unknown}
 */
function scrubbed(err, paths) {
  if (err instanceof GitError) return new GitError(hidePaths(err.message, paths), { code: err.exitCode, stderr: hidePaths(err.stderr, paths) });
  if (err instanceof ToolError) {
    err.message = hidePaths(err.message, paths);
    err.instead = hidePaths(err.instead, paths);
    const any = /** @type {any} */ (err);
    if (Array.isArray(any.lines)) any.lines = any.lines.map((/** @type {unknown} */ l) => (typeof l === 'string' ? hidePaths(l, paths) : l));
  }
  return err;
}

/**
 * Run `body` in a temporary detached worktree of `first`, in a new directory of the system's
 * temporary directory outside the repository. `checkout(sha)` moves it to another commit. The
 * work tree and the index of the repository are never touched. The worktree is removed on every
 * path, also when `body` throws. On SIGINT, SIGTERM or SIGHUP (see onInterrupt) the programs
 * that were started are stopped, no further step of `body` starts a program in the tree, the
 * worktree is removed through git with its directory, and the process ends by the signal. The removal never throws and never
 * replaces the result or the error of `body`: when something is left, `notice` gets one line.
 * Every GitError and ToolError that leaves has the temporary directory replaced by
 * WORKTREE_LABEL. A temporary directory inside the repository, or one that cannot be written, is
 * `[S2-TOOL]`.
 * @template T
 * @param {string} root the main checkout
 * @param {string} first the commit to check out first
 * @param {(tree: string, checkout: (sha: string) => Promise<void>) => Promise<T>} body
 * @param {{ mirror?: boolean, notice?: (line: string) => void, remove?: RemoveTree }} [opts] mirror: link the
 * node_modules of the main checkout (see mirrorNodeModules; default false); remove: how a directory
 * tree is removed (for tests)
 * @returns {Promise<T>}
 */
export async function withTemporaryWorktree(root, first, body, opts = {}) {
  const mirror = opts.mirror ?? false;
  const realRoot = realpathSync(root);
  let base;
  try {
    base = realpathSync(tmpdir());
  } catch (err) {
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `the temporary directory cannot be read (${err.code})`, 'set TMPDIR to a writable directory outside the repository');
  }
  if (inside(base, realRoot)) throw new ToolError('S2-TOOL', 'the temporary directory lies inside the repository', 'set TMPDIR to a directory outside the repository');
  let tmp;
  try {
    tmp = realpathSync(mkdtempSync(join(base, 'square2-tree-')));
  } catch (err) {
    if (!isOsError(err)) throw err;
    throw new ToolError('S2-TOOL', `cannot create a directory in the temporary directory (${err.code})`, 'make the temporary directory writable, or set TMPDIR to a writable directory outside the repository');
  }
  const tree = join(tmp, 'tree');
  const hidden = [tree, tmp];
  /** @type {Promise<void> | null} */
  let adding = null;
  /** @type {Promise<string | null> | null} */
  let cleaning = null;
  /** @returns {Promise<string | null>} the code of what is left, or null */
  const cleanup = () => (cleaning ??= (async () => {
    if (adding) await adding.catch(() => {});
    /** @type {string | null} */
    let left = null;
    try {
      await quietGit(realRoot, ['worktree', 'remove', '--force', '--force', '--end-of-options', tree]);
      left = removeTree(tmp, opts.remove);
      await quietGit(realRoot, ['worktree', 'prune']);
    } catch (err) {
      left = isOsError(err) ? err.code : 'error';
    }
    if (left === null && exists(tmp)) left = 'still there';
    return left;
  })());
  const guard = onInterrupt(cleanup);
  /** @param {string} sha */
  const checkout = async (sha) => {
    await checkoutDetached(tree, sha);
    if (mirror && guard.signal === null) await mirrorNodeModules(realRoot, tree);
  };
  try {
    adding = addWorktree(realRoot, tree, first);
    await adding;
    if (mirror && guard.signal === null) await mirrorNodeModules(realRoot, tree);
    if (guard.signal !== null) await new Promise(() => {});
    return await body(tree, checkout);
  } catch (err) {
    throw scrubbed(err, hidden);
  } finally {
    const left = /** @type {string | null} */ (await guard.finish());
    if (left !== null) opts.notice?.(`notice: a temporary directory of the replay could not be removed (${left}); delete it by hand, and git worktree prune forgets it`);
  }
}
