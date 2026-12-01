import { runJudge } from '../../src/judge/index.mjs';
import { TODAY } from './model-fixture.mjs';

/** @typedef {import('./model-fixture.mjs').Repo} Repo */
/** @typedef {import('../../src/judge/index.mjs').JudgeResult} JudgeResult */

/**
 * @param {Repo} repo
 * @param {string} base
 * @param {{ head?: string, toolRoot?: string, today?: string }} [opts]
 * @returns {Promise<JudgeResult>}
 */
export function judge(repo, base, opts = {}) {
  return runJudge({ root: repo.root, base, head: opts.head, today: opts.today ?? TODAY, toolRoot: opts.toolRoot });
}

/**
 * @param {JudgeResult} result
 * @returns {string[]} the keys of the changes
 */
export function keys(result) {
  return (result.policy?.changes ?? []).map((c) => c[0]);
}

/**
 * @param {JudgeResult} result
 * @returns {string[]} the `[S2-POLICY]` lines of standard output
 */
export function policyLines(result) {
  return result.stdout.split('\n').filter((l) => l.startsWith('[S2-POLICY]'));
}

/**
 * @param {JudgeResult} result
 * @returns {string | null} the digest that standard output prints
 */
export function printedDigest(result) {
  return /^policy_digest: ([0-9a-f]{64})$/m.exec(result.stdout)?.[1] ?? null;
}

/**
 * @param {JudgeResult} result
 * @returns {string} what a failed assertion shows
 */
export function shown(result) {
  return `exit ${result.exitCode}\n${result.stdout}${result.stderr}`;
}

/**
 * @param {string} digest
 * @param {{ id?: string, approver?: string }} [opts]
 * @returns {Record<string, any>} an approval record
 */
export function approval(digest, { id = 'A-1', approver = 'approver-one' } = {}) {
  return { id, approver, date: TODAY, reason: 'reviewed the weaker model', adr: 'docs/decisions.md#approvals', policy_digest: digest };
}

/**
 * @param {Array<Record<string, any>>} records
 * @returns {Record<string, any>} the document of `.square2/approvals.json`
 */
export function approvalsDoc(records) {
  return { schema_version: 2, approvals: [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
}

/**
 * @param {Repo} repo
 * @param {Array<Record<string, any>>} guardrails
 */
export function writeGuardrails(repo, guardrails) {
  repo.write('guardrails', { schema_version: 2, guardrails: [...guardrails].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) });
}

/**
 * @param {Repo} repo
 * @returns {string} the id of HEAD
 */
export function headOf(repo) {
  return repo.git(['rev-parse', 'HEAD']);
}
