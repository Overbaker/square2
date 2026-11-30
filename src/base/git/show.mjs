import { runGit } from '../git.mjs';

/**
 * A file as of a base commit, mapped to the ratchet's union kinds.
 * @typedef {{ kind: 'no-commit' } | { kind: 'absent' } | { kind: 'blob', text: string }} BlobAt
 */

/**
 * @param {string | null | undefined} base
 * @returns {boolean} true for a missing, empty or all-zero base (no previous commit)
 */
export function isNoCommit(base) {
  return base === null || base === undefined || base.trim() === '' || /^0+$/.test(base.trim());
}

/**
 * Path of `path` (relative to `dir`) as git names it from the top level.
 * @param {string} dir
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function topLevelPath(dir, path) {
  const res = await runGit(dir, ['rev-parse', '--show-prefix']);
  const prefix = res.code === 0 ? res.stdout.trim() : '';
  return `${prefix}${path}`;
}

/**
 * Read the blob `<base>:<path>`, where `<base>` is a commit or a tree and
 * `path` is relative to `dir` (which may be below the git top level). An
 * unresolvable base is `no-commit`; a missing path or one that is not a blob
 * (a directory) is `absent`.
 * @param {string} dir
 * @param {string | null | undefined} base
 * @param {string} path
 * @returns {Promise<BlobAt>}
 */
export async function blobAt(dir, base, path) {
  if (isNoCommit(base)) return { kind: 'no-commit' };
  const rev = /** @type {string} */ (base).trim();
  if (rev.startsWith('-')) return { kind: 'no-commit' };
  const res = await runGit(dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{tree}`]);
  if (res.code !== 0) return { kind: 'no-commit' };
  const tree = res.stdout.trim();
  const full = await topLevelPath(dir, path);
  const type = await runGit(dir, ['cat-file', '-t', `${tree}:${full}`]);
  if (type.code !== 0 || type.stdout.trim() !== 'blob') return { kind: 'absent' };
  const shown = await runGit(dir, ['cat-file', 'blob', `${tree}:${full}`]);
  if (shown.code !== 0) return { kind: 'absent' };
  return { kind: 'blob', text: shown.stdout };
}

/**
 * @param {BlobAt} blob
 * @returns {string | null} the text, or null when there is none
 */
export function blobText(blob) {
  return blob.kind === 'blob' ? blob.text : null;
}
