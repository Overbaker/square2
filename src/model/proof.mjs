import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, posix, sep } from 'node:path';
import { ToolError } from '../base/diagnostics.mjs';
import { headHistory, isShallow, parentsOf } from '../base/git.mjs';
import { globProblem, matchGlob } from '../base/glob.mjs';
import { canonicalProblem, parseJson } from './evidence.mjs';
import { runs } from './guardrails.mjs';

/** @typedef {Map<string, import('../base/git.mjs').IndexEntry>} Index */
/** @typedef {import('../base/git.mjs').ResolveCommit} ResolveCommit */
/** @typedef {import('./guardrails.mjs').Guardrail} Guardrail */

/**
 * @typedef {object} ProofContext
 * @property {string} root
 * @property {Index} index
 * @property {readonly string[]} anchors the globs of policy.anchors
 * @property {ResolveCommit} resolveCommit
 */

export const SHALLOW_INSTEAD = 'fetch the full history (git fetch --unshallow) and run again';

/**
 * Why `path` is not evidence the commit contains, or null. Evidence is a file in the index,
 * recorded as a regular file, whose work-tree copy is a regular file with its real path inside
 * the repository.
 * @param {string} root
 * @param {Index} index
 * @param {string} path repository-relative
 * @returns {string | null}
 */
export function trackedProblem(root, index, path) {
  if (posix.normalize(path) !== path || path.startsWith('/') || path === '..' || path.startsWith('../')) return `names ${path}, which is no normalised path inside the repository`;
  const entry = index.get(path);
  if (!entry) return `names ${path}, which is not tracked`;
  if (entry.mode !== '100644' && entry.mode !== '100755') return `names ${path}, which the index records as mode ${entry.mode}, not as a regular file`;
  try {
    if (!lstatSync(join(root, path)).isFile()) return `names ${path}, which is no regular file in the work tree`;
    const realRoot = realpathSync(root);
    const actual = realpathSync(join(root, path));
    if (!actual.startsWith(`${realRoot}${sep}`)) return `names ${path}, which resolves outside the repository`;
    if (actual !== join(realRoot, path)) return `names ${path}, which is below a symbolic link`;
  } catch {
    return `names ${path}, which is missing from the work tree`;
  }
  return null;
}

/**
 * Why an anchor is not `<file>#<id>` with a marker line `<a id="<id>"></a>` in a tracked file
 * that matches one of the anchor globs, or null. Headings are never parsed.
 * @param {string} root
 * @param {Index} index
 * @param {string} anchor
 * @param {readonly string[]} allow
 * @returns {string | null}
 */
export function anchorProblem(root, index, anchor, allow) {
  const hash = anchor.indexOf('#');
  if (hash < 0) return `${anchor} names no id (write <file>#<id>)`;
  const file = anchor.slice(0, hash);
  const id = anchor.slice(hash + 1);
  const problem = trackedProblem(root, index, file);
  if (problem) return problem;
  if (!allow.some((g) => globProblem(g) === null && matchGlob(file, g))) return `points into ${file}, which matches no glob of policy.anchors (${allow.join(', ') || 'none'})`;
  const marker = `<a id="${id}"></a>`;
  let text;
  try {
    text = readFileSync(join(root, file), 'utf8');
  } catch (err) {
    return `names ${file}, which cannot be read (${/** @type {NodeJS.ErrnoException} */ (err).code ?? 'error'})`;
  }
  return hasMarkerLine(text, marker) ? null : `names #${id}, but ${file} has no line ${marker}`;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/**
 * @param {string} line
 * @returns {{ char: string, length: number, rest: string } | null} the fence run that starts the line
 * after at most three spaces, or null; a backtick run whose rest holds a backtick is no fence
 */
function fenceOf(line) {
  const m = FENCE.exec(line);
  if (!m) return null;
  const run = /** @type {string} */ (m[1]);
  const rest = /** @type {string} */ (m[2]);
  if (run[0] === '`' && rest.includes('`')) return null;
  return { char: /** @type {string} */ (run[0]), length: run.length, rest };
}

/**
 * Whether the text holds the marker on a line outside a fenced code block, at the first column,
 * with only white space after it. A fence opens on a line with at most three spaces and a run of
 * three or more backticks or tildes; it closes on a line with at most three spaces, a run of the
 * same character at least as long, and only white space after it; a fence that is not closed runs
 * to the end of the text.
 * @param {string} text
 * @param {string} marker
 * @returns {boolean}
 */
export function hasMarkerLine(text, marker) {
  /** @type {{ char: string, length: number } | null} */
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const found = fenceOf(line);
    if (fence !== null) {
      if (found && found.char === fence.char && found.length >= fence.length && found.rest.trim() === '') fence = null;
      continue;
    }
    if (found) {
      fence = { char: found.char, length: found.length };
      continue;
    }
    if (line.startsWith(marker) && line.slice(marker.length).trim() === '') return true;
  }
  return false;
}

/**
 * Why one replay report does not show `id` firing on `commit` and silent on `parent`, or null.
 * A root commit's report says `"parent": { "sha": null, "fires": false }`.
 * @param {ResolveCommit} resolveCommit
 * @param {any} report
 * @param {string} id
 * @param {string} commit full id
 * @param {string | null} parent full id of the first parent, null for a root commit
 * @returns {Promise<string | null>}
 */
export async function reportProblem(resolveCommit, report, id, commit, parent) {
  if (!report || typeof report !== 'object' || Array.isArray(report) || report.schema_version !== 2 || report.guardrail !== id) return `is no replay report of ${id}`;
  if (typeof report.commit?.sha !== 'string' || await resolveCommit(report.commit.sha) !== commit) return `replays another commit than ${commit.slice(0, 12)}`;
  if (report.commit.fires !== true) return `shows ${id} silent on ${commit.slice(0, 12)}`;
  if (report.parent?.fires !== false) return `does not show ${id} silent on the parent`;
  if (parent === null) return report.parent.sha === null ? null : `names a parent, but ${commit.slice(0, 12)} is a root commit (expected "sha": null)`;
  return typeof report.parent.sha === 'string' && await resolveCommit(report.parent.sha) === parent ? null : `names another parent than ${parent.slice(0, 12)}`;
}

/**
 * Why the tracked replay report at `path` does not show `id` firing on `commit` and not on its
 * first parent, or null. The caller has made sure the history is complete.
 * @param {ProofContext} ctx
 * @param {string} id
 * @param {string} path
 * @param {string} commit full id
 * @returns {Promise<string | null>}
 */
export async function replayProblem(ctx, id, path, commit) {
  const tracked = trackedProblem(ctx.root, ctx.index, path);
  if (tracked) return `replay ${tracked}`;
  let text;
  try {
    text = readFileSync(join(ctx.root, path), 'utf8');
  } catch {
    return `replay ${path} is no JSON replay report`;
  }
  const parsed = parseJson(text);
  if (parsed.error) return parsed.error.reason === 'syntax' ? `replay ${path} is no JSON replay report` : `replay ${path} ${parsed.error.message}`;
  const canonical = canonicalProblem(text, parsed.doc);
  if (canonical) return `replay ${path} ${canonical}`;
  const report = parsed.doc;
  const parent = (await parentsOf(ctx.root, commit))[0] ?? null;
  const problem = await reportProblem(ctx.resolveCommit, report, id, commit, parent);
  return problem === null ? null : `replay ${path} ${problem}`;
}

/**
 * @param {ProofContext} ctx
 * @param {string} sha
 * @returns {Promise<string | null>} why the commit is not in the history of HEAD, or null
 */
export async function commitProblem(ctx, sha) {
  return await ctx.resolveCommit(sha) === undefined ? `commit ${sha} does not resolve in the history of HEAD` : null;
}

/**
 * Why the proof of a guardrail is not valid, or null.
 * @param {ProofContext} ctx
 * @param {Guardrail} g
 * @returns {Promise<string | null>}
 */
export async function proofProblem(ctx, g) {
  const proof = g.proof;
  if (proof === null || proof === undefined) return `guardrail ${g.id} is in ${g.state} without a proof`;
  if (proof.kind === 'decision') {
    const problem = anchorProblem(ctx.root, ctx.index, proof.anchor, ctx.anchors);
    return problem === null ? null : `guardrail ${g.id} decision proof ${proof.anchor} ${problem}`;
  }
  const commit = await ctx.resolveCommit(proof.commit);
  if (commit === undefined) return `guardrail ${g.id} failure proof commit ${proof.commit} does not resolve in the history of HEAD`;
  const problem = await replayProblem(ctx, g.id, proof.replay, commit);
  return problem === null ? null : `guardrail ${g.id} failure proof ${problem}`;
}

/**
 * @param {string} root
 * @param {{ index: Index, anchors: readonly string[] }} opts
 * @returns {ProofContext}
 */
export function proofContext(root, { index, anchors }) {
  return { root, index, anchors, resolveCommit: headHistory(root) };
}

/**
 * Throws `[S2-HISTORY]` when the clone lacks part of its history, so commits cannot be judged.
 * @param {string} root
 * @returns {Promise<void>}
 */
export async function requireFullHistory(root) {
  if (await isShallow(root)) throw new ToolError('S2-HISTORY', 'the repository is a shallow clone, so proof commits, parents and replays cannot be verified', SHALLOW_INSTEAD);
}

/**
 * The problems of the proof of every guardrail in observe or enforce that has one; a missing proof
 * is a record rule of guardrails.mjs. A failure proof needs the full history: a shallow clone is
 * `[S2-HISTORY]`.
 * @param {ProofContext} ctx
 * @param {readonly Guardrail[]} guardrails
 * @returns {Promise<string[]>}
 */
export async function proofProblems(ctx, guardrails) {
  const running = guardrails.filter((g) => runs(g) && g.proof !== null && g.proof !== undefined);
  if (running.some((g) => g.proof?.kind === 'failure')) await requireFullHistory(ctx.root);
  /** @type {string[]} */
  const out = [];
  for (const g of running) {
    const problem = await proofProblem(ctx, g);
    if (problem !== null) out.push(problem);
  }
  return out;
}
