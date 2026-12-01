import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../../src/cli/main.mjs';
import { MODEL_FILES, formatModelFile } from '../../src/model/load.mjs';
import { cleanup, createRepo, git, tempDir } from './model-fixture.mjs';

export { cleanup, git, tempDir };

/** The date that review tests run on, unless they set another one. */
export const REVIEW_TODAY = '2026-11-20';

/** The reviewer of the review settings, unless a test names others. */
export const REVIEWER = Object.freeze({ family: 'openai', provider: 'azure', model: 'model-a' });

/**
 * The content of `.square2/review.json`: schema version 2, one reviewer, and `over`.
 * @param {Record<string, any>} [over]
 * @returns {Record<string, any>}
 */
export function reviewSettings(over = {}) {
  return { schema_version: 2, reviewers: [{ ...REVIEWER }], ...over };
}

/**
 * The content of `.square2/policy.json` of a review repository: branch main, no anchors.
 * @param {Record<string, any>} [over]
 * @returns {Record<string, any>}
 */
export function reviewPolicy(over = {}) {
  return { schema_version: 2, branch: 'main', approvers: ['approver-one'], protected: ['.square2/**'], max_exception_ttl_days: 90, vendored_path: null, ...over };
}

/**
 * @typedef {object} ReviewRepoOptions
 * @property {Record<string, any> | null} [review] the content of `.square2/review.json`; null: no file (default: reviewSettings())
 * @property {Record<string, any>} [policy] the content of `.square2/policy.json` (default: reviewPolicy())
 * @property {Array<Record<string, any>>} [guardrails] (default: none)
 * @property {Record<string, string>} [files] every other file of the first commit
 * @property {Record<string, any> | null} [baseline] the content of `.square2/baseline.json`
 * @property {boolean} [commit] make the first commit (default true)
 */

/**
 * A temporary git repository with the smallest valid model for the review: `policy.json`, an empty
 * `guardrails.json`, `review.json` and the given files, committed once (`model` as message).
 * @param {ReviewRepoOptions} [o]
 */
export function reviewRepo(o = {}) {
  return createRepo((m) => {
    m.policy = o.policy ?? reviewPolicy();
    m.guardrails = o.guardrails ?? [];
    m.review = o.review === undefined ? reviewSettings() : o.review;
    m.baseline = o.baseline ?? null;
    m.files = { ...(o.files ?? {}) };
  }, { commit: o.commit ?? true });
}

/**
 * Write a model file of a repository in canonical form (not staged).
 * @param {string} root
 * @param {keyof typeof MODEL_FILES} key
 * @param {unknown} value
 */
export function writeModelFile(root, key, value) {
  writeFileSync(join(root, MODEL_FILES[key]), formatModelFile(value));
}

/**
 * A transport that fails the test: no test may reach the network.
 * @type {typeof fetch}
 */
export const NO_NETWORK = async (input) => {
  throw new Error(`a test reached the network: ${String(input instanceof Request ? input.url : input)}`);
};

/**
 * @typedef {object} ReviewCliOptions
 * @property {string} cwd
 * @property {Record<string, string | undefined>} [env] the whole environment (SQUARE2_TODAY is REVIEW_TODAY unless given)
 * @property {{ fetch: typeof fetch, repo?: string }} [fake] a fake GitHub: its transport, and GITHUB_REPOSITORY unless env names it
 * @property {typeof fetch} [fetch] the transport (default: NO_NETWORK, or the fake's)
 * @property {any} [gitOps]
 * @property {any} [review]
 * @property {any} [replay]
 * @property {import('../../src/base/process.mjs').Run} [run]
 * @property {Date} [now]
 * @property {string} [toolRoot]
 */

/**
 * The command line in this process, with the fakes of the review: a GitHub transport, freshness
 * checks, a prepare or validate implementation and a candidate replay.
 * @param {string[]} args
 * @param {ReviewCliOptions} o
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export async function reviewCli(args, o) {
  let stdout = '';
  let stderr = '';
  /** @type {Record<string, string | undefined>} */
  const env = { SQUARE2_TODAY: REVIEW_TODAY, ...(o.fake?.repo ? { GITHUB_REPOSITORY: o.fake.repo } : {}), ...(o.env ?? {}) };
  /** @type {any} */
  const io = {
    cwd: o.cwd,
    env,
    stdout: (/** @type {string} */ t) => { stdout += t; },
    stderr: (/** @type {string} */ t) => { stderr += t; },
    fetch: o.fetch ?? o.fake?.fetch ?? NO_NETWORK,
  };
  for (const key of /** @type {const} */ (['gitOps', 'review', 'replay', 'run', 'now', 'toolRoot'])) if (o[key] !== undefined) io[key] = o[key];
  const code = await main(args, io);
  return { code, stdout, stderr };
}

/**
 * @param {{ code: number | null, stdout: string, stderr: string }} r
 * @returns {string} both streams, for an assertion message
 */
export function shown(r) {
  return `exit ${r.code}\n${r.stdout}--\n${r.stderr}`;
}

/**
 * A minimal report of `check` (version 2) for publish-gate.
 * @param {{ head?: string, digest?: string, findings?: Array<Record<string, any>>, guardrails?: Record<string, Record<string, any>>, mode?: 'all' | 'only', exit?: 0 | 1 | 2, command?: 'check' | 'judge' }} [o]
 * @returns {Record<string, any>}
 */
export function checkReport(o = {}) {
  const findings = o.findings ?? [];
  /** @type {Record<string, Record<string, any>>} */
  const guardrails = o.guardrails ?? {};
  for (const f of findings) {
    const s = guardrails[f.guardrail] ??= { state: 'enforce', hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0, unknown: false };
    s.hits++;
    s[f.class]++;
  }
  return {
    schema_version: 2,
    command: o.command ?? 'check',
    tool: { version: '0.1.2' },
    head_sha: o.head ?? 'a'.repeat(40),
    base_sha: null,
    model_digest: o.digest ?? 'd'.repeat(64),
    plan: { mode: o.mode ?? 'all', only: o.mode === 'only' ? ['S2-*'] : [], guardrails: Object.keys(guardrails).sort() },
    today: REVIEW_TODAY,
    exit_code: o.exit ?? (findings.some((f) => f.class === 'new') ? 1 : 0),
    guardrails,
    findings,
    stale: [],
    expired_exceptions: [],
    engine_versions: {},
    diagnostics: [],
    policy: null,
  };
}

/**
 * One finding of a report of version 2.
 * @param {Record<string, any>} over `fingerprint` is required
 * @returns {Record<string, any>}
 */
export function reportFinding(over) {
  return { guardrail: 'S2-DEP-X', path: 'apps/a.ts', subject: 'banned import', line: 3, message: 'banned import', instead: 'use the port', occurrence: 0, class: 'new', ...over };
}
