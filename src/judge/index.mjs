import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClockError, isIsoDate, today as clockToday } from '../base/clock.mjs';
import { EXIT_CANNOT_RUN, EXIT_FINDINGS, EXIT_OK, ToolError, escapeLine, formatDiagnostic } from '../base/diagnostics.mjs';
import { GitError, isShallow } from '../base/git.mjs';
import { resolveCommit } from '../base/git/diff.mjs';
import { gitVersion, mergeBase, mergeTree, repositoryRoot, treeBlob, treeEntry, treeOf, versionAtLeast } from '../base/git/tree.mjs';
import { toolTreeSha256 } from '../base/tool-tree.mjs';
import { parseJson } from '../model/evidence.mjs';
import { MODEL_FILES, loadModelAt, modelDigest } from '../model/load.mjs';
import { admittingApproval, approvalSource } from './approvals.mjs';
import { policyDigest, sortChanges } from './digest.mjs';
import { fileChanges, watchedChanges } from './files.mjs';
import { modelChanges } from './ratchet.mjs';

/** @typedef {import('./digest.mjs').PolicyChange} PolicyChange */
/**
 * @typedef {object} PolicyVerdict the property `policy` of schemas/report.v2.json
 * @property {string} base
 * @property {string} head
 * @property {string} merged_tree
 * @property {boolean} adoption
 * @property {PolicyChange[]} changes
 * @property {string | null} digest
 * @property {string | null} approval
 */
/**
 * @typedef {object} JudgeResult
 * @property {0 | 1 | 2} exitCode
 * @property {string} stdout
 * @property {string} stderr
 * @property {string | null} baseSha
 * @property {string | null} headSha
 * @property {PolicyVerdict | null} policy
 * @property {string} modelDigest the digest of the model of the base; of an empty model when the base has none or was not read
 * @property {string[]} diagnostics the lines `[S2-...]` of an exit 2, one each, sorted; empty otherwise
 * @property {string | null} today the date of the run in use, or null when it was not valid
 */
/**
 * @typedef {object} JudgeOptions
 * @property {string} root the repository
 * @property {string} base the revision of the base
 * @property {string} [head] the revision of the head; HEAD when it is not given
 * @property {string} [today] YYYY-MM-DD
 * @property {string} [toolRoot] the directory of the running copy of the tool
 */

/** The version of the model format that this tool reads. */
export const MODEL_VERSION = 2;
export const LEAST_GIT = Object.freeze({ major: 2, minor: 40 });
export const POLICY_INSTEAD = 'keep the constraint, or get an approval at the base';
/** What a change needs when the base's policy reads the approvals from the candidate. */
export const POLICY_INSTEAD_CANDIDATE = `keep the constraint, or add an approval entry with the printed policy_digest to ${MODEL_FILES.approvals} in this change`;
const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** The digest of a model that holds nothing, as the model layer gives it. */
export const EMPTY_MODEL_DIGEST = modelDigest({ policy: {}, guardrails: [], architecture: null });
const DIAGNOSTIC_LINE = /^\[S2-[A-Z0-9-]+\] /;
const HISTORY_INSTEAD = 'name a commit of this repository and fetch it first (git fetch origin <rev>)';

/**
 * @param {string} sha
 * @returns {string}
 */
function short(sha) {
  return sha.slice(0, 12);
}

/**
 * @param {string[]} lines
 * @returns {string}
 */
function text(lines) {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/**
 * @param {string} root
 * @param {string} rev
 * @param {'base' | 'head'} side
 * @returns {Promise<string>} the full commit id
 */
async function commitOf(root, rev, side) {
  const sha = await resolveCommit(root, rev);
  if (sha === null) throw new ToolError('S2-HISTORY', `the ${side} revision ${JSON.stringify(rev)} does not name a commit of this clone`, HISTORY_INSTEAD);
  return sha;
}

/**
 * The tree hash of the running copy must equal the lock of the base, when the base has one. It runs
 * only for a base with a model: a base without `.square2/policy.json` is an adoption before any
 * other check of the base, whatever lock it holds (a repository that adopts this version over an
 * older tool).
 * @param {string} root
 * @param {string} baseSha
 * @param {string} toolRoot
 */
async function checkVendor(root, baseSha, toolRoot) {
  const instead = 'run the copy of the tool that the base vendors: extract it with git archive <base> <vendored path> and run that copy';
  const entry = await treeEntry(root, baseSha, MODEL_FILES.lock);
  if (entry === null) return;
  const lockText = await treeBlob(root, baseSha, MODEL_FILES.lock);
  const parsed = lockText === null ? null : parseJson(lockText);
  const expected = parsed && !parsed.error && parsed.doc !== null && typeof parsed.doc === 'object' ? parsed.doc.tree_sha256 : undefined;
  if (typeof expected !== 'string') throw new ToolError('S2-VENDOR', `${MODEL_FILES.lock} of the base names no tree_sha256`, instead);
  const actual = toolTreeSha256(toolRoot);
  if (actual !== expected) throw new ToolError('S2-VENDOR', `the running copy of the tool has the tree hash ${actual}, but ${MODEL_FILES.lock} of the base names ${expected}`, instead);
}

/**
 * The version check of the model format: a model file of the candidate that names another
 * `schema_version` than this tool reads cannot be judged by it.
 * @param {string} root
 * @param {string} tree
 */
async function checkFormat(root, tree) {
  for (const [key, path] of Object.entries(MODEL_FILES)) {
    if (key === 'lock') continue;
    const blob = await treeBlob(root, tree, path);
    if (blob === null) continue;
    const parsed = parseJson(blob);
    if (parsed.error || parsed.doc === null || typeof parsed.doc !== 'object' || Array.isArray(parsed.doc)) continue;
    const version = parsed.doc.schema_version;
    if (typeof version === 'number' && version !== MODEL_VERSION) {
      throw new ToolError('S2-JUDGE', `${path} of the candidate has schema_version ${version}, and this tool reads only version ${MODEL_VERSION}`,
        `first land a version of the tool that reads both versions, then change the model; schema_version rises by exactly one`);
    }
  }
}

/**
 * @param {unknown} given
 * @returns {string} the date of the run: the given one, or today's
 */
function todayOf(given) {
  if (given !== undefined) {
    if (typeof given !== 'string' || !isIsoDate(given)) throw new ToolError('S2-USAGE', `the date of the run ${JSON.stringify(String(given))} is no date YYYY-MM-DD`, 'give the date as YYYY-MM-DD');
    return given;
  }
  try {
    return clockToday();
  } catch (err) {
    if (err instanceof ClockError) throw new ToolError('S2-USAGE', err.message, 'set SQUARE2_TODAY to a date YYYY-MM-DD or leave it unset');
    throw err;
  }
}

/**
 * Judge a change: compare the model, the evidence, the protected files and the watched values of
 * the base with those of the candidate, the result of merging the head into the base. Only git
 * objects are read and written: the merge writes its tree and blob objects into the object store,
 * and the work tree, the index and the refs are not touched. Every git call runs at the top level
 * of the repository (the git directory of a bare one), so the result is the same from any
 * directory inside it. Exit 0: no change,
 * an approved change or adoption; 1: a change without an approval at the base; 2: no verdict.
 * @param {JudgeOptions} options
 * @returns {Promise<JudgeResult>}
 */
export async function runJudge(options) {
  /** @type {Seen} */
  const seen = { baseSha: null, headSha: null, modelDigest: EMPTY_MODEL_DIGEST, today: null };
  /** @type {string[]} */
  const roots = typeof options.root === 'string' ? [resolve(options.root)] : [];
  /** @param {string[]} lines @returns {JudgeResult} */
  const cannot = (lines) => ({
    exitCode: EXIT_CANNOT_RUN,
    stdout: '',
    stderr: text(lines),
    ...seen,
    policy: null,
    diagnostics: lines.filter((l) => DIAGNOSTIC_LINE.test(l)).sort(),
  });
  try {
    return await judge(options, seen, roots, cannot);
  } catch (err) {
    if (err instanceof ToolError) return cannot([err.line]);
    if (err instanceof GitError) {
      const message = withoutPaths(String(err.stderr ?? '').trim().split('\n')[0] || err.message.split('\n')[0] || 'no message', roots);
      return cannot([formatDiagnostic('S2-TOOL', `git failed${err.exitCode === null ? '' : ` with exit code ${err.exitCode}`}: ${message}`, 'run the judge inside a git repository with a working git and run again')]);
    }
    throw err;
  }
}

/**
 * A message of git without a path of the machine: the top level and the given root become
 * `<root>` where they stand as a whole path; an absolute path in quotes is replaced as a whole,
 * with its spaces; then every other absolute path, up to the next white space or closing mark,
 * becomes `<path>`. A text after a scheme and `://` (a URL) is left as it is.
 * @param {string} message
 * @param {readonly string[]} roots
 * @returns {string}
 */
export function withoutPaths(message, roots) {
  let out = message;
  for (const root of [...new Set(roots)].filter((r) => r !== '' && r !== '/').sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`${root.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}(?=$|[/\\s'"\`)\\]}>,;:])`, 'g'), '<root>');
  }
  out = out.replace(/'\/[^']*'|"\/[^"]*"|`\/[^`]*`/g, (quoted) => `${quoted[0]}<path>${quoted[0]}`);
  return out.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"`)\]}>,;]*)|(^|[\s'"`([{<=:,])\/[^\s'"`)\]}>,;]*/g,
    (match, url, before) => (url !== undefined ? url : `${before}<path>`));
}

/** @typedef {{ baseSha: string | null, headSha: string | null, modelDigest: string, today: string | null }} Seen */

/**
 * @param {JudgeOptions} options
 * @param {Seen} seen
 * @param {string[]} roots the directories that messages show as `<root>`
 * @param {(lines: string[]) => JudgeResult} cannot
 * @returns {Promise<JudgeResult>}
 */
async function judge(options, seen, roots, cannot) {
  if (typeof options.base !== 'string' || options.base === '') {
    throw new ToolError('S2-USAGE', 'judge needs the base revision', 'give --base <rev>');
  }
  const today = todayOf(options.today);
  seen.today = today;
  if (typeof options.root !== 'string' || options.root === '') {
    throw new ToolError('S2-USAGE', 'the root of the judge is no directory name', 'give the directory of the repository as text');
  }
  const toolRoot = resolve(options.toolRoot ?? PACKAGE_ROOT);
  const top = await repositoryRoot(resolve(options.root));
  if (top === null) {
    throw new ToolError('S2-TOOL', 'the root of the judge is no git repository (or does not exist)', 'run the judge inside a clone of the repository');
  }
  const root = resolve(top);
  roots.push(root);
  const version = await gitVersion(root);
  if (!versionAtLeast(version, LEAST_GIT)) {
    throw new ToolError('S2-TOOL', `git ${version.major}.${version.minor}.${version.patch} cannot merge without a work tree with the attributes of the base (git merge-tree --write-tree with --attr-source needs git 2.40 or later)`, 'install git 2.40 or later');
  }
  const baseSha = await commitOf(root, options.base, 'base');
  seen.baseSha = baseSha;
  const headSha = await commitOf(root, options.head ?? 'HEAD', 'head');
  seen.headSha = headSha;
  const mergeInstead = 'merge the base into the branch, resolve the conflicts, and push again';
  if (await mergeBase(root, baseSha, headSha) === null) {
    if (await isShallow(root)) {
      throw new ToolError('S2-HISTORY', `the clone is shallow and holds no merge base of the base ${short(baseSha)} and the head ${short(headSha)}`, 'fetch the full history (git fetch --unshallow, or a checkout with fetch-depth: 0) and run again');
    }
    throw new ToolError('S2-JUDGE', `the head ${short(headSha)} and the base ${short(baseSha)} have unrelated histories`, mergeInstead);
  }
  const merged = await mergeTree(root, baseSha, headSha);
  if (merged.status === 'driver') {
    const names = merged.names.map((n) => (n === '' ? '""' : n)).join(', ');
    throw new ToolError('S2-TOOL', `the configuration of this clone defines the merge driver ${names}, a program that the merge could start`,
      'run the judge in a clone whose configuration defines no merge driver (git config --includes --get-regexp "^merge[.].*[.]driver$" prints nothing)');
  }
  if (merged.status === 'refused') {
    throw new ToolError('S2-TOOL', `git merge-tree refused to merge the head ${short(headSha)} into the base ${short(baseSha)}: ${withoutPaths(merged.message, roots)}`, 'repair the clone until git merge-tree works in it, then run again');
  }
  if (merged.status === 'conflict') {
    const paths = merged.paths.length > 0 ? ` (${merged.paths.join(', ')})` : '';
    throw new ToolError('S2-JUDGE', `the head ${short(headSha)} does not merge cleanly into the base ${short(baseSha)}${paths}`, mergeInstead);
  }
  const baseTree = await treeOf(root, baseSha);
  /** @type {PolicyVerdict} */
  const verdict = { base: baseSha, head: headSha, merged_tree: merged.tree, adoption: false, changes: [], digest: null, approval: null };
  const notice = `square2 judge: base ${short(baseSha)}, head ${short(headSha)}, merged tree ${short(merged.tree)}`;

  const baseModel = await loadModelAt(root, baseSha, { today });
  if (baseModel.present) seen.modelDigest = baseModel.model.digest;
  const tail = { baseSha, headSha, modelDigest: seen.modelDigest, today, diagnostics: /** @type {string[]} */ ([]) };
  if (!baseModel.present) {
    const line = formatDiagnostic('S2-ADOPTION', `the base ${short(baseSha)} has no ${MODEL_FILES.policy}, so there is nothing to weaken`, 'review the new model by hand; from the next change on, the judge compares with it');
    return { exitCode: EXIT_OK, stdout: text([line]), stderr: text([notice]), ...tail, policy: { ...verdict, adoption: true } };
  }
  await checkVendor(root, baseSha, toolRoot);
  if (baseModel.model.diagnostics.length > 0) {
    return cannot([`square2 judge: the model of the base ${short(baseSha)} is invalid, so the judge has nothing to compare with`, ...baseModel.model.diagnostics]);
  }
  await checkFormat(root, merged.tree);
  const candidate = await loadModelAt(root, merged.tree, { today });
  if (candidate.present && candidate.model.diagnostics.length > 0) {
    return cannot([`square2 judge: the model of the candidate (merged tree ${short(merged.tree)}) is invalid`, ...candidate.model.diagnostics]);
  }
  const base = baseModel.model;
  const changes = sortChanges([
    ...modelChanges(base, candidate.present ? candidate.model : null),
    ...await fileChanges(root, baseTree, merged.tree, base),
    ...await watchedChanges(root, baseTree, merged.tree, base),
  ]);
  if (changes.length === 0) {
    return { exitCode: EXIT_OK, stdout: '', stderr: text([notice, 'square2 judge: no change needs an approval']), ...tail, policy: verdict };
  }
  const digest = policyDigest(changes);
  const inCandidate = approvalSource(base) === 'candidate' && candidate.present;
  const approval = admittingApproval(base, digest, candidate.present ? candidate.model : null);
  const instead = inCandidate ? POLICY_INSTEAD_CANDIDATE : POLICY_INSTEAD;
  const lines = [...changes.map(([key]) => formatDiagnostic('S2-POLICY', key, instead)), `policy_digest: ${digest}`];
  if (approval) lines.push(`policy_approval: ${escapeLine(approval.id)} by ${escapeLine(approval.approver)}`);
  const summary = approval
    ? `square2 judge: ${changes.length} change(s), admitted by the approval ${escapeLine(approval.id)} of the ${inCandidate ? 'candidate' : 'base'}`
    : inCandidate
      ? `square2 judge: ${changes.length} change(s) need an approval: add an entry with policy_digest ${digest} to ${MODEL_FILES.approvals} in this change, by one of the approvers of the base`
      : `square2 judge: ${changes.length} change(s) need an approval at the base: add an entry with policy_digest ${digest} to ${MODEL_FILES.approvals} on the base branch first`;
  return {
    exitCode: approval ? EXIT_OK : EXIT_FINDINGS,
    stdout: text(lines),
    stderr: text([notice, summary]),
    ...tail,
    policy: { ...verdict, changes, digest, approval: approval ? approval.id : null },
  };
}
