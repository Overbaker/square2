import { ToolError } from '../base/diagnostics.mjs';
import { GitError, isAncestor, isShallow } from '../base/git.mjs';
import { resolveCommit } from '../base/git/worktree.mjs';
import { looksSecret } from '../base/secrets.mjs';
import { parseJson } from '../model/evidence.mjs';
import { loadModel } from '../model/load.mjs';
import { readCandidateJson, readFixtures, recordProblems, recordTexts, replay as replayGuardrail } from './replay.mjs';

/** @typedef {import('../model/guardrails.mjs').Guardrail} Guardrail */
/** @typedef {import('./replay.mjs').ReplayResult} ReplayResult */

/** The one state of a candidate guardrail. */
export const CANDIDATE_STATE = 'proposed';

/**
 * @param {string} a
 * @param {string} b
 * @returns {boolean} whether two commit ids name the same commit: one is a prefix of the other
 */
function sameCommit(a, b) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(x) && /^[0-9a-f]{7,64}$/.test(y) && (x.startsWith(y) || y.startsWith(x));
}

/**
 * A candidate guardrail of the review: one JSON guardrail record in state `proposed` (looked at
 * first; any other state is refused with a message that names `proposed`), with no text that holds
 * U+0000, that passes the schema of a guardrail and the record rules of the model, with no text
 * that looks like a secret, and with an id that `existingIds` does not hold. With `commit`, the
 * candidate has a failure proof that names that commit. Text is read as JSON first.
 * @param {unknown} value a record, or its JSON text
 * @param {{ existingIds?: Iterable<string>, commit?: string }} [ctx]
 * @returns {{ ok: true, guardrail: Guardrail } | { ok: false, problems: string[] }}
 */
export function validateCandidate(value, ctx = {}) {
  let doc = value;
  if (typeof value === 'string') {
    const parsed = parseJson(value);
    if (parsed.error) return { ok: false, problems: [`the candidate is no JSON: ${parsed.error.message}`] };
    doc = parsed.doc;
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, problems: ['the candidate is no JSON object with one guardrail record'] };
  const record = /** @type {Record<string, any>} */ (doc);
  if (record.state !== CANDIDATE_STATE) {
    return { ok: false, problems: [`a candidate must be in state "${CANDIDATE_STATE}", not ${JSON.stringify(record.state ?? null)}`] };
  }
  const problems = recordProblems(record);
  if (recordTexts(record).some(looksSecret)) problems.push('the candidate holds a text that looks like a secret');
  if (typeof record.id === 'string' && new Set(ctx.existingIds ?? []).has(record.id)) problems.push(`the model already has a guardrail ${record.id}`);
  if (ctx.commit !== undefined) {
    const proof = record.proof;
    if (!(isFailureProof(proof) && sameCommit(proof.commit, ctx.commit))) problems.push(`a candidate of commit ${ctx.commit.slice(0, 12)} needs a failure proof that names that commit`);
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, guardrail: /** @type {Guardrail} */ (record) };
}

/**
 * @param {unknown} proof
 * @returns {proof is { kind: 'failure', commit: string }}
 */
function isFailureProof(proof) {
  return proof !== null && typeof proof === 'object' && /** @type {any} */ (proof).kind === 'failure' && typeof (/** @type {any} */ (proof).commit) === 'string';
}

/**
 * @typedef {object} CandidateOutcome
 * @property {boolean} post whether the candidate fires newly on every commit it was replayed on
 * @property {string} reason
 * @property {string | null} guardrail the id of the candidate, null when it is not valid
 * @property {Array<{ commit: string, result: ReplayResult | null, error: string | null }>} replays
 * @property {string[]} lines what the review prints, one line each
 */

/**
 * @param {string} sha
 * @returns {string}
 */
function short(sha) {
  return sha.slice(0, 12);
}

/**
 * @param {string} root
 * @param {string} commit
 * @returns {Promise<string>} the full id of a commit of the history of HEAD
 */
async function historyCommit(root, commit) {
  if (typeof commit !== 'string' || commit.trim() === '') throw new ToolError('S2-USAGE', 'a commit of the candidate is empty', 'name the commit that brought the defect');
  try {
    const sha = await resolveCommit(root, commit);
    if (sha === null || !(await isAncestor(root, sha, 'HEAD'))) {
      throw new ToolError('S2-HISTORY', `${JSON.stringify(commit)} is no commit of the history of HEAD`, 'name a commit of the history of HEAD');
    }
    return sha;
  } catch (err) {
    if (err instanceof GitError) throw new ToolError('S2-TOOL', `git failed while resolving ${JSON.stringify(commit)}: ${err.message.split('\n')[0]}`, 'make sure git works in this repository and run again');
    throw err;
  }
}

/**
 * Evaluate the candidate in `candidate` (a file with one guardrail record) with the fixtures in
 * `fixtures` (required): validate it as a candidate (its id must be new to the model of `root`
 * and to `existingIds`; with `commit`, its failure proof must name that commit) and its fixtures,
 * then replay it on each commit (`commits`, or `commit`, or else the commit of its failure proof).
 * A shallow clone is `[S2-HISTORY]` at the start. Every commit is resolved first (`commit` before
 * the validation, which then gets its full id): an empty one is `[S2-USAGE]`, one outside the
 * history of HEAD is `[S2-HISTORY]`. It is to be posted only when every replay shows it firing on the commit and not
 * on its first parent; a replay that the pipeline could not judge never posts.
 * @param {{
 *   root: string,
 *   candidate: string,
 *   fixtures?: string | null,
 *   commit?: string,
 *   commits?: readonly string[],
 *   existingIds?: Iterable<string>,
 *   run?: import('../base/process.mjs').Run,
 *   today?: string,
 *   notice?: (line: string) => void,
 *   resolveBin?: (name: string, pkg: string) => string[],
 *   replay?: typeof replayGuardrail,
 * }} options `replay` stands in for the replay of learn/replay.mjs
 * @returns {Promise<CandidateOutcome>}
 */
export async function evaluateCandidate(options) {
  const replay = options.replay ?? replayGuardrail;
  if (typeof options.fixtures !== 'string' || options.fixtures === '') throw new ToolError('S2-USAGE', 'a candidate needs its fixtures', 'give the directory with the trees bad and good of the candidate');
  /** @param {string[]} lines */
  const invalid = (lines) => ({ post: false, reason: 'invalid candidate', guardrail: null, replays: [], lines });
  let shallow;
  try {
    shallow = await isShallow(options.root);
  } catch (err) {
    if (err instanceof GitError) throw new ToolError('S2-TOOL', 'git failed while looking at the history', 'make sure git works in this repository and run again');
    throw err;
  }
  if (shallow) throw new ToolError('S2-HISTORY', 'the repository is a shallow clone, so the first parent of a commit cannot be known', 'fetch the full history (git fetch --unshallow) and run again');
  const given = options.commit === undefined ? undefined : await historyCommit(options.root, options.commit);
  let value;
  try {
    value = readCandidateJson(options.candidate);
  } catch (err) {
    if (!(err instanceof ToolError)) throw err;
    return invalid([`candidate: ${err.line}`]);
  }
  const model = await loadModel(options.root, { today: options.today, notice: (line) => options.notice?.(line) });
  const existingIds = [...model.guardrails.map((g) => g.id), ...(options.existingIds ?? [])];
  const valid = validateCandidate(value, { existingIds, ...(given !== undefined ? { commit: given } : {}) });
  const name = /** @type {any} */ (value)?.id;
  const label = typeof name === 'string' ? `candidate ${name}` : 'candidate';
  if (!valid.ok) return invalid(valid.problems.map((p) => `${label}: ${p}`));
  const record = valid.guardrail;
  const id = record.id;
  const fixtures = readFixtures(options.fixtures, { strict: true, label: 'the fixtures' });
  if (fixtures.problems.length > 0) return invalid(fixtures.problems.map((p) => `${label}: ${p}`));
  const proof = record.proof;
  const named = options.commits ? [...options.commits] : given !== undefined ? [given] : isFailureProof(proof) ? [proof.commit] : [];
  if (named.length === 0) return { post: false, reason: 'names no commit', guardrail: id, replays: [], lines: [`candidate ${id}: names no commit to replay`] };
  /** @type {string[]} */
  const commits = [];
  for (const commit of named) commits.push(await historyCommit(options.root, commit));
  /** @type {CandidateOutcome['replays']} */
  const replays = [];
  /** @type {string[]} */
  const lines = [];
  /** @type {string | null} */
  let reason = null;
  for (const commit of commits) {
    try {
      const { results } = await replay({ root: options.root, candidate: options.candidate, fixtures: options.fixtures, commit, run: options.run, today: options.today, notice: options.notice, resolveBin: options.resolveBin });
      const result = results[0] ?? null;
      replays.push({ commit, result, error: null });
      if (result === null || result.report.commit.sha !== commit) {
        reason ??= 'replay ran on another commit';
        lines.push(`candidate ${id}: the replay of ${short(commit)} ran on another commit`);
      } else if (!result.report.commit.fires) {
        reason ??= 'does not fire on the commit';
        lines.push(`candidate ${id}: does not fire on ${short(commit)}`);
      } else if (result.report.parent.fires) {
        reason ??= 'already fires on the parent';
        lines.push(`candidate ${id}: fires on ${short(commit)}, but already on its parent`);
      } else {
        lines.push(`candidate ${id}: fires on ${short(commit)} and not on its parent`);
      }
    } catch (err) {
      if (!(err instanceof ToolError)) throw err;
      replays.push({ commit, result: null, error: err.line });
      reason ??= 'replay failed';
      lines.push(`candidate ${id}: the replay of ${short(commit)} failed: ${err.line}`);
    }
  }
  return { post: reason === null, reason: reason ?? 'fires on every named commit and not on its parent', guardrail: id, replays, lines };
}
