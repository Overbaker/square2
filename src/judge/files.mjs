import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { compareStrings } from '../base/canonical-json.mjs';
import { matchAny } from '../base/glob.mjs';
import { treeBlob, treeDiff } from '../base/git/tree.mjs';
import { parseJson } from '../model/evidence.mjs';
import { MODEL_FILES } from '../model/load.mjs';
import { approvalSource } from './approvals.mjs';

/** @typedef {import('./digest.mjs').PolicyChange} PolicyChange */
/** @typedef {{ policy: Record<string, any>, guardrails: ReadonlyArray<Record<string, any>> }} BaseModel */

/** The model and evidence files: the ratchet compares them as data, not as files. */
const DATA_FILES = new Set(/** @type {string[]} */ (Object.entries(MODEL_FILES).filter(([key]) => key !== 'lock').map(([, path]) => path)));

/**
 * @param {unknown} arg an argument of a command
 * @param {boolean} first whether it is the first argument, the program: it names a path only when it holds a slash
 * @returns {string[]} the repository paths it names: the argument, or for an option `-x=<value>` the value
 */
function argumentPaths(arg, first) {
  if (typeof arg !== 'string') return [];
  const value = arg.startsWith('-') && arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : arg;
  if (first && !value.includes('/')) return [];
  const path = repositoryPath(value);
  return path === null ? [] : [path];
}

/**
 * @param {unknown} arg a path as a command or a setting writes it
 * @returns {string | null} the repository path, or null when it names none
 */
function repositoryPath(arg) {
  if (typeof arg !== 'string') return null;
  const placeholder = /^\{(?:root|repo)\}(?:\/+|$)/;
  const text = placeholder.test(arg) ? arg.replace(placeholder, '') : arg;
  if (text === '' || text.startsWith('-') || text.startsWith('/') || /[{}\0]/.test(text) || /^[A-Za-z]:/.test(text)) return null;
  const path = posix.normalize(text).replace(/\/+$/, '');
  if (path === '' || path === '.' || path.startsWith('../') || path === '..') return null;
  return path;
}

/**
 * Every repository path named in the arguments of a guardrail of the engine `command`, also as the
 * value of an option written `-x=<path>`. The first argument, the program, counts only when it
 * holds a slash.
 * @param {ReadonlyArray<Record<string, any>>} guardrails
 * @returns {Set<string>}
 */
export function commandFiles(guardrails) {
  /** @type {Set<string>} */
  const out = new Set();
  for (const g of guardrails) {
    if (g.check?.engine !== 'command') continue;
    const argv = g.check?.options?.argv;
    (Array.isArray(argv) ? argv : []).forEach((arg, i) => {
      for (const path of argumentPaths(arg, i === 0)) out.add(path);
    });
  }
  return out;
}

/**
 * The configuration path of every engine that the policy names (`policy.engines.<name>.config`).
 * @param {Record<string, any>} policy
 * @returns {Set<string>}
 */
export function engineConfigFiles(policy) {
  /** @type {Set<string>} */
  const out = new Set();
  const engines = policy.engines !== null && typeof policy.engines === 'object' ? policy.engines : {};
  for (const settings of Object.values(engines)) {
    const path = settings !== null && typeof settings === 'object' ? repositoryPath(settings.config) : null;
    if (path !== null) out.add(path);
  }
  return out;
}

/**
 * A predicate for the protected paths of the base: the globs of `policy.protected`, the vendored
 * directory, `.square2/lock.json`, the configuration of every engine of the policy with every
 * path below it, and the exact path named by an argument of a `command` guardrail (a directory
 * that a command reads is protected by a glob of `policy.protected`). The model and evidence
 * files are not among them: the ratchet compares them as data.
 * @param {BaseModel} base
 * @returns {(path: string) => boolean}
 */
export function protectedPaths(base) {
  const globs = Array.isArray(base.policy.protected) ? base.policy.protected : [];
  const vendored = typeof base.policy.vendored_path === 'string' ? base.policy.vendored_path : null;
  const named = commandFiles(base.guardrails);
  const configs = engineConfigFiles(base.policy);
  return (path) => {
    if (DATA_FILES.has(path)) return false;
    if (path === MODEL_FILES.lock || named.has(path) || configs.has(path)) return true;
    for (const dir of configs) if (path.startsWith(`${dir}/`)) return true;
    if (vendored !== null && (path === vendored || path.startsWith(`${vendored}/`))) return true;
    return matchAny(path, globs);
  };
}

/**
 * The protected paths whose mode or object differs between the two trees: `file <path>` with
 * `{ mode, oid }` before and after, null where the path does not exist.
 * @param {string} root
 * @param {string} baseTree
 * @param {string} candidateTree
 * @param {BaseModel} base
 * @returns {Promise<PolicyChange[]>}
 */
export async function fileChanges(root, baseTree, candidateTree, base) {
  const isProtected = protectedPaths(base);
  return (await treeDiff(root, baseTree, candidateTree))
    .filter((c) => isProtected(c.path))
    .map((c) => /** @type {PolicyChange} */ ([`file ${c.path}`, c.before, c.after]));
}

/**
 * @param {unknown} doc
 * @param {string} pointer a JSON pointer: empty for the whole document, else `/` and tokens
 * @returns {{ found: true, value: unknown } | { found: false }}
 */
export function resolvePointer(doc, pointer) {
  if (pointer === '') return { found: true, value: doc };
  if (!pointer.startsWith('/')) return { found: false };
  let value = doc;
  for (const raw of pointer.slice(1).split('/')) {
    const token = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(value)) {
      if (!/^(?:0|[1-9]\d*)$/.test(token) || Number(token) >= value.length) return { found: false };
      value = value[Number(token)];
    } else if (value !== null && typeof value === 'object' && Object.hasOwn(value, token)) {
      value = /** @type {Record<string, unknown>} */ (value)[token];
    } else return { found: false };
  }
  return { found: true, value };
}

/**
 * @param {string} root
 * @param {string} tree
 * @param {string} path
 * @param {Map<string, unknown>} cache
 * @returns {Promise<unknown>} the parsed JSON document of a regular file of the tree, or undefined
 */
async function jsonAt(root, tree, path, cache) {
  const key = `${tree}\0${path}`;
  if (!cache.has(key)) {
    const text = await treeBlob(root, tree, path);
    const parsed = text === null ? null : parseJson(text);
    cache.set(key, parsed === null || parsed.error ? undefined : parsed.doc);
  }
  return cache.get(key);
}

/**
 * The watched values of the base (`policy.watched`, entries `<path>#<JSON pointer>`): a value that
 * the base holds and that the candidate changes or no longer holds is `watched <entry>`. When the
 * base's `policy.approval_source` is `candidate`, an entry inside `.square2/approvals.json` is not
 * compared: the approval of the change is written there, and it must not move the digest it
 * names.
 * @param {string} root
 * @param {string} baseTree
 * @param {string} candidateTree
 * @param {BaseModel} base
 * @returns {Promise<PolicyChange[]>}
 */
export async function watchedChanges(root, baseTree, candidateTree, base) {
  const watched = Array.isArray(base.policy.watched) ? [...base.policy.watched].sort(compareStrings) : [];
  const fromCandidate = approvalSource(base) === 'candidate';
  /** @type {Map<string, unknown>} */
  const cache = new Map();
  /** @type {PolicyChange[]} */
  const out = [];
  for (const entry of watched) {
    if (typeof entry !== 'string' || !entry.includes('#')) continue;
    const hash = entry.indexOf('#');
    const path = entry.slice(0, hash);
    if (fromCandidate && path === MODEL_FILES.approvals) continue;
    const pointer = entry.slice(hash + 1);
    const before = resolvePointer(await jsonAt(root, baseTree, path, cache), pointer);
    if (!before.found || before.value === undefined) continue;
    const doc = await jsonAt(root, candidateTree, path, cache);
    const after = doc === undefined ? { found: /** @type {const} */ (false) } : resolvePointer(doc, pointer);
    if (after.found && isDeepStrictEqual(before.value, after.value)) continue;
    out.push(/** @type {PolicyChange} */ ([`watched ${entry}`, /** @type {any} */ (before.value), after.found ? /** @type {any} */ (after.value) : null]));
  }
  return out;
}
