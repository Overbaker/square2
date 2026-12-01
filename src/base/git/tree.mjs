import { devNull } from 'node:os';
import { resolve } from 'node:path';
import { GitError, NO_HOOKS, git, gitEnv, runGit } from '../git.mjs';
import { run } from '../process.mjs';

/** @typedef {{ mode: string, type: string, oid: string }} TreeEntry */
/** @typedef {{ path: string, before: { mode: string, oid: string } | null, after: { mode: string, oid: string } | null }} TreeChange */
/**
 * @typedef {{ status: 'clean', tree: string } | { status: 'conflict', tree: string, paths: string[] }
 *   | { status: 'refused', message: string } | { status: 'driver', names: string[] }} MergeResult
 */

/**
 * @param {string} dir
 * @returns {Promise<{ major: number, minor: number, patch: number }>} the version of the git at hand
 */
export async function gitVersion(dir) {
  const text = await git(dir, ['version']);
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) throw new GitError(`git version printed no version: ${text.trim()}`, { code: 0, stderr: '' });
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0) };
}

/**
 * @param {{ major: number, minor: number }} version
 * @param {{ major: number, minor: number }} least
 * @returns {boolean} whether the version is at least `least`
 */
export function versionAtLeast(version, least) {
  return version.major > least.major || (version.major === least.major && version.minor >= least.minor);
}

/** What a merge without a work tree may read besides the two commits: no system or user configuration, no attributes file. */
const ISOLATED_ENV = Object.freeze({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1' });

/**
 * The settings that an isolated git call gets on its command line: no hooks, no attributes file,
 * and the repository itself as a safe directory (the normal environment accepted it before; the
 * isolated one cannot read the user configuration that may mark it safe).
 * @param {string} at the top level of the repository, or the git directory of a bare one
 * @returns {string[]}
 */
export function isolatedSettings(at) {
  return [`core.hooksPath=${NO_HOOKS}`, `core.attributesFile=${devNull}`, `safe.directory=${at}`];
}

/**
 * Run git like runGit, but without the system and the user configuration, without the system
 * attributes and without `core.attributesFile`.
 * @param {string} dir the top level of the repository, or the git directory of a bare one
 * @param {string[]} args
 * @returns {Promise<import('../git.mjs').GitResult>}
 */
async function isolatedGit(dir, args) {
  const at = resolve(dir);
  const pre = isolatedSettings(at).flatMap((c) => ['-c', c]);
  let res;
  try {
    res = await run(['git', ...pre, '-C', at, ...args], { cwd: at, maxBuffer: 256 * 1024 * 1024, extraEnv: { ...gitEnv(), ...ISOLATED_ENV } });
  } catch (err) {
    throw new GitError(`cannot run git: ${/** @type {Error} */ (err).message}`, { code: null, stderr: '' });
  }
  if (res.code === null) throw new GitError(`git ${args[0] ?? ''} ended by ${res.signal ?? 'a signal'}`, { code: null, stderr: res.stderr });
  return { code: res.code, stdout: res.stdout, stderr: res.stderr };
}

/** Settings of the merge that the configuration of the clone may not change. */
const MERGE_SETTINGS = Object.freeze(['merge.default=text', 'merge.renormalize=false', 'merge.renames=true']);

/**
 * The names of the merge drivers that the configuration of the clone defines (`merge.<name>.driver`,
 * includes followed, any name, the empty one too), read in the environment of the merge.
 * @param {string} dir the top level of the repository, or the git directory of a bare one
 * @returns {Promise<string[]>} sorted, each once
 */
export async function mergeDrivers(dir) {
  const res = await isolatedGit(dir, ['config', '--includes', '--null', '--name-only', '--get-regexp', '^merge\\..*\\.driver$']);
  if (res.code === 1 && res.stdout === '') return [];
  if (res.code !== 0) throw new GitError(`git config failed (${res.code}): ${res.stderr.trim()}`, { code: res.code, stderr: res.stderr });
  /** @type {Set<string>} */
  const names = new Set();
  for (const key of res.stdout.split('\0')) {
    if (key === '') continue;
    names.add(key.startsWith('merge.') && key.endsWith('.driver') && key.length >= 'merge..driver'.length ? key.slice('merge.'.length, -'.driver'.length) : key);
  }
  return [...names].sort();
}

/**
 * @param {string} dir
 * @param {string} a a full commit id
 * @param {string} b a full commit id
 * @returns {Promise<string | null>} a merge base of the two commits, or null when git finds none
 */
export async function mergeBase(dir, a, b) {
  const res = await runGit(dir, ['merge-base', '--end-of-options', a, b]);
  if (res.code === 1 && res.stdout.trim() === '') return null;
  if (res.code !== 0) throw new GitError(`git merge-base failed (${res.code}): ${res.stderr.trim()}`, { code: res.code, stderr: res.stderr });
  return res.stdout.trim();
}

/**
 * The directory every git call of a reader of objects runs in: the top level of the work tree, or
 * the git directory of a bare repository; null when `dir` is in no repository.
 * @param {string} dir
 * @returns {Promise<string | null>}
 */
export async function repositoryRoot(dir) {
  let res;
  try {
    res = await runGit(dir, ['rev-parse', '--is-bare-repository', '--absolute-git-dir']);
  } catch {
    return null;
  }
  if (res.code !== 0) return null;
  const [bare = '', gitDir = ''] = res.stdout.trim().split('\n');
  if (bare === 'true') return gitDir;
  const top = await runGit(dir, ['rev-parse', '--show-toplevel']);
  return top.code === 0 && top.stdout.trim() !== '' ? top.stdout.trim() : null;
}

/**
 * The tree of merging the commit `theirs` into the commit `ours`, written as git objects only
 * (`git merge-tree --write-tree`): no work tree, no index, no checkout. The merge takes its
 * attributes from the tree of `ours` (`--attr-source`, git 2.40 or later), not from a file of the
 * work tree, and reads no system or user configuration; the default merge, renormalization and
 * rename detection are fixed on its command line. When the configuration
 * of the clone defines a merge driver, nothing is merged: the result names the drivers. A merge
 * with conflicts gives the paths in conflict; a merge that git refuses (for example unrelated
 * histories) gives the first line of its message.
 * @param {string} dir
 * @param {string} ours a full commit id
 * @param {string} theirs a full commit id
 * @returns {Promise<MergeResult>}
 */
export async function mergeTree(dir, ours, theirs) {
  for (const rev of [ours, theirs]) {
    if (!/^[0-9a-f]{40,64}$/.test(rev)) throw new GitError(`mergeTree needs full commit ids, not ${JSON.stringify(rev)}`, { code: null, stderr: '' });
  }
  const names = await mergeDrivers(dir);
  if (names.length > 0) return { status: 'driver', names };
  const settings = MERGE_SETTINGS.flatMap((c) => ['-c', c]);
  const res = await isolatedGit(dir, [...settings, `--attr-source=${ours}`, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', '--end-of-options', ours, theirs]);
  if (res.code !== 0 && res.code !== 1) {
    return { status: 'refused', message: res.stderr.trim().split('\n')[0]?.replace(/^fatal:\s*/, '') || `git merge-tree exited ${res.code}` };
  }
  const [tree = '', ...rest] = res.stdout.split('\0');
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new GitError(`git merge-tree printed no tree: ${res.stdout.slice(0, 80)}`, { code: res.code, stderr: res.stderr });
  if (res.code === 0) return { status: 'clean', tree };
  return { status: 'conflict', tree, paths: [...new Set(rest.filter((p) => p !== ''))].sort() };
}

/**
 * Every path whose mode or object differs between two trees (or commits), recursively, without
 * rename detection. A side where the path does not exist is null.
 * @param {string} dir
 * @param {string} from
 * @param {string} to
 * @returns {Promise<TreeChange[]>} sorted by path
 */
export async function treeDiff(dir, from, to) {
  const out = await git(dir, ['diff-tree', '-r', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv', '--end-of-options', from, to, '--']);
  const fields = out.split('\0');
  /** @type {TreeChange[]} */
  const changes = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const head = /** @type {string} */ (fields[i]);
    if (!head.startsWith(':')) continue;
    const [modeA = '', modeB = '', oidA = '', oidB = ''] = head.slice(1).split(' ');
    const side = (/** @type {string} */ mode, /** @type {string} */ oid) => (/^0+$/.test(mode) ? null : { mode, oid });
    changes.push({ path: /** @type {string} */ (fields[i + 1]), before: side(modeA, oidA), after: side(modeB, oidB) });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The entry of a tree at a path, read literally (no pathspec magic), or null when there is none.
 * @param {string} dir
 * @param {string} tree a commit or a tree
 * @param {string} path repository-relative
 * @returns {Promise<TreeEntry | null>}
 */
export async function treeEntry(dir, tree, path) {
  if (tree.startsWith('-') || path === '') return null;
  const res = await runGit(dir, ['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', tree, '--', path]);
  if (res.code !== 0) throw new GitError(`git ls-tree failed: ${res.stderr.trim()}`, { code: res.code, stderr: res.stderr });
  for (const record of res.stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0 || record.slice(tab + 1) !== path) continue;
    const [mode = '', type = '', oid = ''] = record.slice(0, tab).split(' ');
    return { mode, type, oid };
  }
  return null;
}

/**
 * The text of a regular file of a tree, or null when the path is no regular file there.
 * @param {string} dir
 * @param {string} tree a commit or a tree
 * @param {string} path repository-relative
 * @returns {Promise<string | null>}
 */
export async function treeBlob(dir, tree, path) {
  const entry = await treeEntry(dir, tree, path);
  if (entry === null || entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) return null;
  return git(dir, ['cat-file', 'blob', entry.oid]);
}

/**
 * @param {string} dir
 * @param {string} commit a full commit id
 * @returns {Promise<string>} the id of its tree
 */
export async function treeOf(dir, commit) {
  return (await git(dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{tree}`])).trim();
}
