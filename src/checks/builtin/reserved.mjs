import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { compareStrings } from '../../base/canonical-json.mjs';
import { ToolError } from '../../base/diagnostics.mjs';
import { executable, GitError, isRegularFile, listIndex, runGit } from '../../base/git.mjs';
import { isOsError } from '../../base/process.mjs';
import { gitFailure, noticeProgram } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').RawFinding} RawFinding */
/** @typedef {import('../../model/architecture.mjs').Reserved} Reserved */
/** @typedef {Map<string, import('../../base/git.mjs').IndexEntry>} Index */

export const RESERVED_ID = 'ARCH-RESERVED';

const MANIFEST = '.square2/architecture.json';

/** The errors of a reserved directory that are faults of the tree. */
const UNREADABLE = Object.freeze(['ENOENT', 'ENOTDIR']);

/**
 * @template T
 * @param {() => Promise<T>} work
 * @param {(line: string) => void} notice
 * @param {string} root
 * @returns {Promise<T>}
 */
async function gitStep(work, notice, root) {
  try {
    return await work();
  } catch (err) {
    if (err instanceof GitError) throw gitFailure(err, 'checking reserved files', 'make sure git works in this repository and run again', notice, [root]);
    throw err;
  }
}

/**
 * @param {Reserved} rule
 * @param {string} source
 * @returns {RegExp}
 */
function compile(rule, source) {
  try {
    return new RegExp(source);
  } catch (err) {
    throw new ToolError('S2-MODEL', `reserved entry ${rule.id} has an invalid regular expression ${JSON.stringify(source)}: ${err instanceof Error ? err.message : String(err)}`, `fix the pattern of reserved entry ${rule.id} in ${MANIFEST}`);
  }
}

/**
 * The blobs of a directory at the base commit.
 * @param {string} root
 * @param {string} dir
 * @param {string} base
 * @param {(line: string) => void} notice
 * @returns {Promise<{ path: string, mode: string, oid: string }[]>}
 */
async function baseFiles(root, dir, base, notice) {
  const result = await gitStep(() => runGit(root, ['--literal-pathspecs', 'ls-tree', '-z', base, '--', `${dir}/`]), notice, root);
  if (result.code !== 0) {
    noticeProgram(notice, `git (reading ${dir} at the base commit)`, result, [root]);
    throw new ToolError('S2-HISTORY', `cannot read ${dir} at the base commit ${base}: git exited ${result.code}`, 'fetch the base commit or name one');
  }
  /** @type {{ path: string, mode: string, oid: string }[]} */
  const out = [];
  for (const record of result.stdout.split('\0')) {
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode = '', type, oid = ''] = record.slice(0, tab).split(' ');
    if (type === 'blob') out.push({ path: record.slice(tab + 1), mode, oid });
  }
  return out;
}

/**
 * @param {string} root
 * @param {string} path
 * @param {(line: string) => void} notice
 * @returns {Promise<string>} the object id of the work-tree bytes, without filters
 */
async function hashObject(root, path, notice) {
  const r = await gitStep(() => runGit(root, ['hash-object', '--no-filters', '--', path]), notice, root);
  if (r.code !== 0) {
    noticeProgram(notice, `git hash-object (${path})`, r, [root]);
    throw new ToolError('S2-TOOL', `git hash-object failed for ${path}: it exited ${r.code}`, 'make the file readable and run again');
  }
  return r.stdout.trim();
}

/**
 * @param {string} root
 * @param {Reserved} rule
 * @param {Index} index
 * @param {string | null} base
 * @param {RawFinding[]} findings
 * @param {(line: string) => void} notice
 */
async function checkDirectory(root, rule, index, base, findings, notice) {
  const pattern = compile(rule, rule.pattern);
  const prefixPattern = compile(rule, rule.prefix_pattern ?? rule.pattern);
  /**
   * @param {string} path
   * @param {string} subject
   * @param {string} message
   * @param {string} instead
   */
  const report = (path, subject, message, instead) =>
    findings.push({ guardrail: RESERVED_ID, path, subject: `reserved ${rule.id}: ${subject}`, message: `reserved/${rule.id}: ${message}`, instead });
  /** @type {Set<string>} */
  const invalid = new Set();
  /**
   * @param {string} name
   * @param {string} path
   * @returns {bigint | string | undefined}
   */
  const prefixOf = (name, path) => {
    const match = prefixPattern.exec(name);
    if (!match && !pattern.test(name)) return undefined;
    const value = match?.[/** @type {number} */ (rule.unique_prefix)];
    if (!value || (rule.append_only && !/^\d+$/.test(value))) {
      if (invalid.has(path)) return undefined;
      invalid.add(path);
      report(path, `${name} has an invalid prefix`, `invalid prefix from capture group ${rule.unique_prefix}`, 'select a nonempty capture group (decimal digits for append_only)');
      return undefined;
    }
    return rule.append_only ? BigInt(value) : value;
  };

  const existing = new Set();
  /** @type {{ version: bigint | string, path: string } | undefined} */
  let maximum;
  if (rule.append_only && base) {
    for (const { path, mode, oid } of await baseFiles(root, rule.dir, base, notice)) {
      const name = posix.basename(path);
      if (!pattern.test(name)) continue;
      existing.add(path);
      const version = prefixOf(name, path);
      if (version !== undefined && (!maximum || version > maximum.version)) maximum = { version, path };
      const abs = join(root, path);
      const same = index.has(path) && isRegularFile(abs, root) &&
        mode === (executable(lstatSync(abs).mode) ? '100755' : '100644') &&
        await hashObject(root, path, notice) === oid;
      if (!same) report(path, `${name} was changed or removed`, 'file present at the base was changed or removed', 'restore the base file and append a new file');
    }
  }

  const dir = join(root, rule.dir);
  /** @param {string} why */
  const unreadable = (why) => report(rule.dir, 'directory cannot be read', `cannot read directory (${why})`, 'restore the reserved directory');
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || realpathSync(dir) !== join(realpathSync(root), rule.dir)) {
      unreadable('symbolic link');
      return;
    }
    if (!st.isDirectory()) {
      unreadable('ENOTDIR');
      return;
    }
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareStrings(a.name, b.name));
  } catch (err) {
    if (!isOsError(err)) throw err;
    if (!UNREADABLE.includes(err.code)) throw new ToolError('S2-TOOL', `cannot read the reserved directory ${rule.dir} (${err.code})`, 'make the directory readable and run again');
    unreadable(err.code);
    return;
  }
  /** @type {Map<bigint | string, string>} */
  const prefixes = new Map();
  for (const entry of entries) {
    const path = posix.join(rule.dir, entry.name);
    const matchesName = pattern.test(entry.name);
    if (!entry.isFile()) {
      if (rule.strict) report(path, `${entry.name} is not a regular file`, 'is not a regular file', 'use a regular file in this directory');
      continue;
    }
    if (!matchesName && rule.strict && !rule.exclude?.includes(entry.name)) {
      report(path, `${entry.name} does not match the pattern`, 'filename does not match the reserved pattern or an exclusion', 'rename the file to match the declared pattern or move it out of the directory');
    }
    if (rule.unique_prefix === undefined) continue;
    const prefix = prefixOf(entry.name, path);
    if (prefix === undefined) continue;
    const previous = prefixes.get(prefix);
    if (previous) report(path, `${entry.name} shares its prefix`, `shares prefix ${prefix} with ${previous}`, 'give each matching file a unique prefix');
    else prefixes.set(prefix, path);
    if (matchesName && maximum && !existing.has(path) && prefix <= maximum.version) {
      report(path, `${entry.name} has a prefix that does not exceed the base`, `new prefix ${prefix} must exceed base prefix ${maximum.version} in ${maximum.path}`, 'append a file with a higher numeric prefix');
    }
  }
}

/**
 * The findings of every reserved entry. An append_only entry needs the base commit: without one
 * the check cannot judge it, which is `[S2-HISTORY]`.
 * @param {string} root
 * @param {readonly Reserved[]} reserved
 * @param {string | null} base the resolved base commit
 * @param {(line: string) => void} [notice] gets the lines that a failed git command printed
 * @returns {Promise<RawFinding[]>}
 */
export async function checkReserved(root, reserved, base, notice = () => {}) {
  const missing = reserved.find((rule) => rule.append_only && !base);
  if (missing) throw new ToolError('S2-HISTORY', `reserved entry ${missing.id} is append_only, and the base commit cannot be resolved`, 'fetch the base commit or name one');
  /** @type {RawFinding[]} */
  const findings = [];
  const rules = reserved.filter((rule) => rule.strict || rule.unique_prefix !== undefined);
  if (rules.length === 0) return findings;
  const index = await gitStep(() => listIndex(root), notice, root);
  for (const rule of rules) await checkDirectory(root, rule, index, base, findings, notice);
  return findings;
}

/** @type {import('../index.mjs').Check} */
export const check = {
  name: 'reserved',
  fixtures: false,
  async check(ctx) {
    if (!ctx.guardrails.some((g) => g.id === RESERVED_ID)) return { findings: [], version: 'builtin', unknown: [] };
    const m = ctx.model.architecture;
    if (!m) throw new ToolError('S2-MODEL', `${MANIFEST} is missing, and guardrail ${RESERVED_ID} needs it`, `add ${MANIFEST}, or move guardrail ${RESERVED_ID} out of observe and enforce`);
    return { findings: await checkReserved(ctx.root, m.reserved, ctx.base, ctx.notice), version: 'builtin', unknown: [] };
  },
};
