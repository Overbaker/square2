import { Buffer } from 'node:buffer';
import { git, runGit } from '../git.mjs';

/** Config that a repository or user could set to change diff output. */
export const DIFF_CONFIG = Object.freeze(['-c', 'core.quotePath=false', '-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.external=', '-c', 'color.diff=false']);
/** Flags every diff passes, whatever the repository configures. */
export const DIFF_FLAGS = Object.freeze(['--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/']);

/**
 * @typedef {object} Commit
 * @property {string} sha
 * @property {string[]} parents
 * @property {string} author
 * @property {string} date ISO committer date
 * @property {string} message full commit message
 */

/**
 * Per-path change status between two commits, rename-aware: new path to
 * `{status, old}` (old path for renames and copies).
 * @param {string} dir
 * @param {string | null} from
 * @param {string} to
 * @returns {Promise<Map<string, { status: string, old: string | null }>>}
 */
export async function nameStatus(dir, from, to) {
  const base = from ?? (await emptyTree(dir));
  const out = await git(dir, [...DIFF_CONFIG, 'diff', '--name-status', '-z', '--find-renames', base, to, '--']);
  const parts = out.split('\0').filter((x) => x !== '');
  /** @type {Map<string, { status: string, old: string | null }>} */
  const map = new Map();
  for (let i = 0; i < parts.length;) {
    const st = parts[i];
    if (st.startsWith('R') || st.startsWith('C')) {
      map.set(parts[i + 2], { status: st[0], old: parts[i + 1] });
      i += 3;
    } else {
      map.set(parts[i + 1], { status: st[0], old: null });
      i += 2;
    }
  }
  return map;
}

/**
 * Size in bytes of each blob at `rev` for the given paths (missing paths are 0).
 * @param {string} dir
 * @param {string} rev
 * @param {string[]} paths
 * @returns {Promise<Map<string, number>>}
 */
export async function blobSizes(dir, rev, paths) {
  /** @type {Map<string, number>} */
  const out = new Map();
  if (paths.length === 0) return out;
  const res = await runGit(dir, ['cat-file', '--batch-check=%(objectsize)'], { input: paths.map((p) => `${rev}:${p}`).join('\n') + '\n' });
  const lines = res.stdout.split('\n');
  paths.forEach((p, i) => {
    const n = Number(lines[i]);
    out.set(p, Number.isFinite(n) ? n : 0);
  });
  return out;
}

/**
 * @param {string} dir
 * @returns {Promise<string>}
 */
export async function emptyTree(dir) {
  return (await git(dir, ['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
}

/**
 * Commits in `(from, to]`, oldest first. `from === null` means all ancestors of `to`.
 * @param {string} dir
 * @param {string | null} from
 * @param {string} to
 * @param {{ firstParent?: boolean }} [opts]
 * @returns {Promise<Commit[]>}
 */
export async function commitsInRange(dir, from, to, opts = {}) {
  const range = from ? `${from}..${to}` : to;
  const out = await git(dir, ['log', '--reverse', ...(opts.firstParent ? ['--first-parent'] : []), '--format=%H%x00%P%x00%an%x00%cI%x00%B%x1e', range, '--']);
  return out
    .split('\x1e')
    .map((r) => r.replace(/^\n/, ''))
    .filter((r) => r.trim() !== '')
    .map((r) => {
      const [sha, parents, author, date, ...msg] = r.split('\0');
      return { sha, parents: parents.trim() === '' ? [] : parents.trim().split(' '), author, date, message: msg.join('\0').replace(/\n+$/, '') };
    });
}

/**
 * Paths a commit touches relative to its first parent.
 * @param {string} dir
 * @param {Commit} commit
 * @returns {Promise<string[]>}
 */
export async function commitPaths(dir, commit) {
  const base = commit.parents[0] ?? (await emptyTree(dir));
  const out = await git(dir, [...DIFF_CONFIG, 'diff', '--name-only', '-z', '--no-renames', base, commit.sha, '--']);
  return out.split('\0').filter((p) => p !== '').sort();
}

/**
 * @param {string} dir
 * @param {string} rev
 * @returns {Promise<string | null>}
 */
export async function resolveCommit(dir, rev) {
  if (rev.startsWith('-')) return null;
  const res = await runGit(dir, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return res.code === 0 ? res.stdout.trim() : null;
}

/**
 * @typedef {object} DiffSection
 * @property {string} path new path (old path for a deletion)
 * @property {string | null} old the old path of a rename or copy, else null
 * @property {string} text the section, from `diff --git` to the next one
 */

/**
 * Split a unified diff into per-file sections, rename-aware: a pure rename
 * (no hunks) and binary changes are sections too.
 * @param {string} diff
 * @returns {DiffSection[]}
 */
export function diffSections(diff) {
  /** @type {DiffSection[]} */
  const out = [];
  for (const text of diff.split(/^(?=diff --git )/m)) {
    if (!text.startsWith('diff --git ')) continue;
    /** @type {string | null} */
    let from = null;
    /** @type {string | null} */
    let to = null;
    /** @type {string | null} */
    let renameFrom = null;
    /** @type {string | null} */
    let renameTo = null;
    for (const line of text.split('\n')) {
      if (line.startsWith('@@')) break;
      const m = /^(rename|copy) (from|to) (.*)$/.exec(line);
      if (m) {
        const p = unquoteGitPath(m[3]);
        if (m[2] === 'from') renameFrom = p;
        else renameTo = p;
      } else if (line.startsWith('--- ')) from = headerPath(line.slice(4));
      else if (line.startsWith('+++ ')) to = headerPath(line.slice(4));
    }
    let path = renameTo ?? to ?? from;
    let old = renameFrom;
    if (path === null) {
      const h = /^diff --git (?:"?a\/)(.*?)"? (?:"?b\/)(.*?)"?$/.exec(text.split('\n')[0]);
      path = h ? unquoteGitPath(h[2]) : text.split('\n')[0].slice('diff --git '.length);
    }
    out.push({ path, old: old !== null && old !== path ? old : null, text });
  }
  return out;
}

/**
 * @param {string} value
 * @returns {string | null}
 */
function headerPath(value) {
  const raw = value.startsWith('"') ? value : value.split('\t', 1)[0];
  const decoded = unquoteGitPath(raw);
  return decoded === '/dev/null' ? null : decoded.replace(/^[ab]\//, '');
}

const C_ESCAPES = /** @type {Record<string, number>} */ ({ a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 });

/**
 * Decode a C-quoted git path (`"a\tb"`, `"\303\251"`); unquoted paths pass through.
 * @param {string} value
 * @returns {string}
 */
export function unquoteGitPath(value) {
  if (!value.startsWith('"')) return value;
  /** @type {number[]} */
  const bytes = [];
  for (let i = 1; i < value.length; i++) {
    const ch = value[i];
    if (ch === '"') break;
    if (ch !== '\\') {
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
      continue;
    }
    const next = value[i + 1];
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(value.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (next in C_ESCAPES) {
      bytes.push(C_ESCAPES[next]);
      i += 1;
    } else {
      throw new Error(`invalid escape in quoted path ${value}`);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}
