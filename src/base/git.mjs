import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { childEnv, isOsError, run } from './process.mjs';

export class GitError extends Error {
  /**
   * @param {string} message
   * @param {{ code: number | null, stderr: string }} detail
   */
  constructor(message, detail) {
    super(message);
    this.name = 'GitError';
    this.exitCode = detail.code;
    this.stderr = detail.stderr;
  }
}

/** Variables that would redirect git away from the directory we name with `-C`. */
export const GIT_REDIRECT_VARS = Object.freeze(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_CEILING_DIRECTORIES', 'GIT_PREFIX']);

/** `core.hooksPath` value that disables hooks on this platform. */
export const NO_HOOKS = devNull;

/** Settings every git run gets on top of the allow-listed environment. */
const GIT_SETTINGS = Object.freeze({ GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });

/**
 * Environment for git: the allow-listed environment of the caller, minus every variable that
 * redirects the repository, plus GIT_TERMINAL_PROMPT=0 and LC_ALL=C. It is what runGit gives git.
 * @param {Record<string, string | undefined>} [base]
 * @returns {Record<string, string | undefined>}
 */
export function gitEnv(base = process.env) {
  /** @type {Record<string, string | undefined>} */
  const env = {};
  for (const [k, v] of Object.entries(childEnv(base))) if (!GIT_REDIRECT_VARS.includes(k.toUpperCase())) env[k] = v;
  return { ...env, ...GIT_SETTINGS };
}

/** @typedef {{ code: number, stdout: string, stderr: string }} GitResult */

/**
 * Run `git -c core.hooksPath=<null device> -C <dir> <args>` through the one process runner:
 * no shell, the environment of gitEnv, standard input closed after `input`. Resolves with the
 * exit code; rejects with GitError when git cannot be started (an error of the operating system),
 * prints more than the output limit, or ends by a signal or the time limit. Any other error of the
 * runner is a fault of the tool and is not caught.
 * @param {string} dir
 * @param {string[]} args
 * @param {{ input?: string, maxBuffer?: number, config?: string[], timeoutMs?: number }} [opts] `config` adds `-c` pairs
 * @returns {Promise<GitResult>}
 */
export async function runGit(dir, args, opts = {}) {
  const pre = [`core.hooksPath=${NO_HOOKS}`, ...(opts.config ?? [])].flatMap((c) => ['-c', c]);
  const at = resolve(dir);
  if (!isDirectory(at)) throw new GitError(`cannot run git: no directory ${at}`, { code: null, stderr: '' });
  let res;
  try {
    res = await run(['git', ...pre, '-C', at, ...args], { cwd: at, input: opts.input, maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024, timeoutMs: opts.timeoutMs, extraEnv: gitEnv() });
  } catch (err) {
    const e = /** @type {any} */ (err);
    if (!isOsError(err) && !(err instanceof Error && e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) throw err;
    throw new GitError(`cannot run git: ${e.message}`, { code: null, stderr: '' });
  }
  if (res.code === null) throw new GitError(`git ${args[0] ?? ''} ended by ${res.signal ?? 'a signal'}`, { code: null, stderr: res.stderr });
  return { code: res.code, stdout: res.stdout, stderr: res.stderr };
}

/**
 * Like runGit, but a non-zero exit throws GitError. Returns stdout.
 * @param {string} dir
 * @param {string[]} args
 * @param {{ input?: string, config?: string[] }} [opts]
 * @returns {Promise<string>}
 */
export async function git(dir, args, opts = {}) {
  const res = await runGit(dir, args, opts);
  if (res.code !== 0) throw new GitError(`git ${args.join(' ')} failed (${res.code}): ${res.stderr.trim()}`, { code: res.code, stderr: res.stderr });
  return res.stdout;
}

/**
 * @param {string} dir
 * @returns {Promise<string | null>} the work tree top level, or null outside git
 */
export async function topLevel(dir) {
  try {
    const res = await runGit(dir, ['rev-parse', '--show-toplevel']);
    return res.code === 0 ? res.stdout.trim() : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} path
 * @returns {boolean} whether the path is a directory (a link to one counts)
 */
export function isDirectory(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} path */
export function quotedPathspec(path) {
  return "':(literal)" + path.replaceAll("'", "'\\''") + "'";
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {Promise<string>} standard output of a git command that must succeed
 */
export async function gitOutput(cwd, args) {
  const r = await runGit(cwd, args);
  if (r.code !== 0) throw new GitError(`git ${args[0]} failed: ${r.stderr.trim()}`, { code: r.code, stderr: r.stderr });
  return r.stdout;
}

/**
 * @param {string} cwd
 * @returns {Promise<string | null>} the full id of HEAD when the checkout has no tracked or unignored change, else null
 */
export async function cleanHead(cwd) {
  cwd = resolve(cwd);
  if (await gitOutput(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=normal']) !== '') return null;
  return (await gitOutput(cwd, ['rev-parse', 'HEAD'])).trim();
}

/** @typedef {{ mode: string }} IndexEntry */

/**
 * The index (what the next commit records): path to mode.
 * @param {string} root
 * @returns {Promise<Map<string, IndexEntry>>}
 */
export async function listIndex(root) {
  root = resolve(root);
  const empty = await runGit(root, ['hash-object', '-t', 'tree', '--stdin'], { input: '' });
  if (empty.code !== 0) throw new GitError(`git hash-object failed: ${empty.stderr.trim()}`, { code: empty.code, stderr: empty.stderr });
  const r = await runGit(root, ['diff-index', '--cached', '--ita-invisible-in-index', '--no-renames', '-z', empty.stdout.trim(), '--']);
  if (r.code !== 0) throw new GitError(`git diff-index failed: ${r.stderr.trim()}`, { code: r.code, stderr: r.stderr });
  /** @type {Map<string, IndexEntry>} */
  const index = new Map();
  const fields = r.stdout.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , , status] = /** @type {string} */ (fields[i]).split(' ');
    index.set(/** @type {string} */ (fields[i + 1]), { mode: status === 'U' ? 'unmerged' : /** @type {string} */ (mode) });
  }
  return index;
}

/**
 * Regular files a commit of the work tree would contain: tracked files that still exist plus
 * untracked files that are not ignored. A symbolic link is not a regular file (git records its
 * target text), so it is never listed and never read through. Sorted, POSIX, repository-relative.
 * @param {string} root
 * @returns {Promise<string[]>}
 */
export async function listFiles(root) {
  root = resolve(root);
  const r = await runGit(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (r.code !== 0) throw new GitError(`git ls-files failed: ${r.stderr.trim()}`, { code: r.code, stderr: r.stderr });
  const base = realRoot(root);
  const seen = new Set();
  for (const path of r.stdout.split('\0')) {
    if (path !== '' && !seen.has(path) && isRegularFile(join(base, path))) seen.add(path);
  }
  return [...seen].sort();
}

/**
 * @param {string} root
 * @returns {string} the absolute real path of the root, so that only links inside it count
 */
function realRoot(root) {
  return realpathSync.native(resolve(root));
}

/** @param {string} abs */
function hasLinkedParent(abs) {
  const dir = dirname(abs);
  return realpathSync.native(dir) !== dir;
}

/**
 * @param {string} abs the path, absolute or relative to the working directory
 * @param {string} [root] the repository root: then true only for a regular file inside it, where the path and
 * the root may each be written through a link above the root, a link at or below the root is refused, and a
 * root that is no directory gives false
 * @returns {boolean}
 */
export function isRegularFile(abs, root) {
  try {
    if (root === undefined) {
      const full = resolve(abs);
      return !hasLinkedParent(full) && lstatSync(full).isFile();
    }
    const base = realRoot(root);
    if (!statSync(base).isDirectory()) return false;
    const full = resolve(abs);
    const ancestors = [];
    for (let dir = dirname(full); ; dir = dirname(dir)) {
      ancestors.unshift(dir);
      if (dirname(dir) === dir) break;
    }
    const top = ancestors.find((dir) => realpathSync.native(dir) === base);
    if (top === undefined) return false;
    const inside = join(base, relative(top, full));
    return !hasLinkedParent(inside) && lstatSync(inside).isFile();
  } catch {
    return false;
  }
}

/**
 * @param {number} mode
 * @returns {boolean} the executable bit as git records it: the owner-execute bit alone
 */
export function executable(mode) {
  return (mode & 0o100) !== 0;
}

/**
 * @param {string} abs
 * @returns {string} what a path holds now: content hash, link target or absence
 */
function fingerprintPath(abs) {
  try {
    if (hasLinkedParent(abs)) return 'missing';
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) return `link:${readlinkSync(abs)}`;
    if (st.isFile()) {
      const fd = openSync(abs, 'r');
      try {
        const hash = createHash('sha256');
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let size;
        while ((size = readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, size));
        return `file:${executable(st.mode) ? 'x' : '-'}:${hash.digest('hex')}`;
      } finally {
        closeSync(fd);
      }
    }
    return st.isDirectory() ? 'dir' : 'other';
  } catch {
    return 'missing';
  }
}

/**
 * The tracked and unignored state of the work tree as git sees it, plus the bytes of every
 * path git reports as changed or untracked (so a second write to a modified file shows too).
 * Ignored paths are not part of it.
 * @param {string} root
 * @returns {Promise<Map<string, string>>}
 */
export async function statusSnapshot(root) {
  root = resolve(root);
  const r = await runGit(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  if (r.code !== 0) throw new GitError(`git status failed: ${r.stderr.trim()}`, { code: r.code, stderr: r.stderr });
  /** @type {Map<string, string>} */
  const snap = new Map([['\0status', r.stdout]]);
  const base = realRoot(root);
  for (const { path } of statusRecords(r.stdout)) snap.set(path, fingerprintPath(join(base, path)));
  return snap;
}

/**
 * @param {Map<string, string>} snapshot from statusSnapshot
 * @returns {string[]} the paths whose work-tree copy differs from the index, untracked and unmerged ones included
 */
export function unstagedPaths(snapshot) {
  return statusRecords(snapshot.get('\0status') ?? '').filter((rec) => rec.unstaged).map((rec) => rec.path);
}

/**
 * @param {string} text output of `git status --porcelain=v2 -z`
 * @returns {{ path: string, unstaged: boolean, xy: string }[]} unstaged: the work tree differs from the
 * index; xy: the two status letters of `git status --short`
 */
function statusRecords(text) {
  const tokens = text.split('\0');
  /** @type {{ path: string, unstaged: boolean, xy: string }[]} */
  const records = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = /** @type {string} */ (tokens[i]);
    const xy = t.slice(2, 4).replaceAll('.', ' ');
    const unstaged = t[3] !== '.';
    if (t.startsWith('1 ')) records.push({ path: t.split(' ').slice(8).join(' '), unstaged, xy });
    else if (t.startsWith('2 ')) {
      records.push({ path: t.split(' ').slice(9).join(' '), unstaged, xy });
      i++;
    }
    else if (t.startsWith('u ')) records.push({ path: t.split(' ').slice(10).join(' '), unstaged: true, xy });
    else if (t.startsWith('? ')) records.push({ path: t.slice(2), unstaged: true, xy: '??' });
  }
  return records;
}

/**
 * @param {Map<string, string>} before
 * @param {Map<string, string>} after
 * @returns {string[]} paths whose state differs ('\0status' when only the status text did)
 */
export function snapshotDiff(before, after) {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].filter((k) => before.get(k) !== after.get(k)).sort();
}

/**
 * Tracked paths whose work-tree copy has CRLF (or mixed) line ends while the index copy has LF.
 * @param {string} root
 * @param {readonly string[]} paths
 * @returns {Promise<string[]>}
 */
export async function convertedLineEnds(root, paths) {
  /** @type {Set<string>} */
  const out = new Set();
  for (let start = 0; start < paths.length;) {
    let end = start;
    let size = 0;
    while (end < paths.length && (end === start || size + /** @type {string} */ (paths[end]).length < 64 * 1024)) size += /** @type {string} */ (paths[end++]).length + 1;
    const r = await runGit(root, ['ls-files', '--eol', '-z', '--', ...paths.slice(start, end)]);
    if (r.code !== 0) throw new GitError(`git ls-files --eol failed: ${r.stderr.trim()}`, { code: r.code, stderr: r.stderr });
    for (const rec of r.stdout.split('\0')) {
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const info = rec.slice(0, tab);
      if (/\bi\/lf\b/.test(info) && /\bw\/(?:crlf|mixed)\b/.test(info)) out.add(rec.slice(tab + 1));
    }
    start = end;
  }
  return [...out].sort();
}

/**
 * @param {string} root
 * @returns {Promise<boolean>} whether the clone lacks part of its history
 */
export async function isShallow(root) {
  return (await runGit(root, ['rev-parse', '--is-shallow-repository'])).stdout.trim() === 'true';
}

/** @typedef {(sha: string) => Promise<string | undefined>} ResolveCommit */

/**
 * @param {string} root
 * @returns {ResolveCommit}
 */
export function headHistory(root) {
  root = resolve(root);
  /** @type {Promise<Set<string>> | undefined} */
  let history;
  const load = async () => {
    const result = await runGit(root, ['rev-list', '--ignore-missing', 'HEAD']);
    if (result.code !== 0) throw new GitError(result.stderr.trim(), { code: result.code, stderr: result.stderr });
    return new Set(result.stdout.trimEnd().split('\n'));
  };
  return async (sha) => {
    if (!/^[0-9a-f]{7,64}$/.test(sha)) return undefined;
    if (!history) {
      history = load();
      history.catch(() => { history = undefined; });
    }
    const commits = await history;
    if (commits.has(sha)) return sha;
    const matches = [...commits].filter((commit) => commit.startsWith(sha));
    return matches.length === 1 ? matches[0] : undefined;
  };
}

/**
 * @param {string} root
 * @param {string} commit full id
 * @returns {Promise<string[]>} its parents, first parent first (empty for a root commit)
 */
export async function parentsOf(root, commit) {
  const r = await runGit(root, ['rev-list', '--parents', '-n', '1', commit]);
  if (r.code !== 0) throw new GitError(`git rev-list failed for ${commit}: ${r.stderr.trim()}`, { code: r.code, stderr: r.stderr });
  return r.stdout.trim().split(' ').slice(1);
}

/**
 * @param {string} root
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {Promise<boolean>}
 */
export async function isAncestor(root, ancestor, descendant) {
  return (await runGit(root, ['merge-base', '--is-ancestor', ancestor, descendant])).code === 0;
}

/**
 * `git status --short` lines of the changed and untracked paths the caller keeps, read without
 * pathspecs (git's pathspec globs differ from the manifest's).
 * @param {string} root
 * @param {(path: string) => boolean} keep
 * @returns {Promise<string[]>}
 */
export async function shortStatus(root, keep) {
  const r = await runGit(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--no-renames']);
  if (r.code !== 0) throw new GitError(`git status failed: ${r.stderr.trim()}`, { code: r.code, stderr: r.stderr });
  return statusRecords(r.stdout).filter((rec) => keep(rec.path)).map((rec) => {
    const quoted = JSON.stringify(rec.path);
    return `${rec.xy} ${quoted.slice(1, -1) === rec.path ? rec.path : quoted}`;
  });
}

/**
 * The comparison commit: the commit of `base` when it is given, else the merge base of HEAD and
 * `refs/remotes/origin/<branch>` when that ref exists, else null.
 * @param {string} root
 * @param {{ base?: string | null, branch?: string | null }} [options]
 * @returns {Promise<string | null>}
 */
export async function resolveBase(root, { base, branch } = {}) {
  root = resolve(root);
  if (base !== undefined && base !== null) {
    const r = base.startsWith('-') ? null : await runGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`]);
    if (r === null || r.code !== 0) throw new GitError(`base ${JSON.stringify(base)} does not name a commit`, { code: r ? r.code : null, stderr: r ? r.stderr : '' });
    return r.stdout.trim();
  }
  if (!branch) return null;
  const ref = `refs/remotes/origin/${branch}`;
  const exists = await runGit(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  if (exists.code !== 0) return null;
  const merge = await runGit(root, ['merge-base', 'HEAD', exists.stdout.trim()]);
  return merge.code === 0 ? merge.stdout.trim() : null;
}
