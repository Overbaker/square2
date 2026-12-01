import { compareStrings } from '../base/canonical-json.mjs';

/** @typedef {import('../model/evidence.mjs').Approval} Approval */

/**
 * The approval of the base that admits a list of changes with this digest: an entry of the base's
 * `approvals.json` whose `policy_digest` is the digest and whose approver is one of the base's
 * `policy.approvers`. The candidate's approvals are never asked. With several, the first by id.
 * @param {{ policy: Record<string, any>, evidence: { approvals: readonly Approval[] } } | null} base the model of the base
 * @param {string} digest
 * @returns {Approval | null}
 */
export function admittingApproval(base, digest) {
  if (base === null) return null;
  const approvers = new Set(Array.isArray(base.policy.approvers) ? base.policy.approvers : []);
  const matching = base.evidence.approvals
    .filter((a) => a.policy_digest === digest && approvers.has(a.approver))
    .sort((a, b) => compareStrings(a.id, b.id));
  return matching[0] ?? null;
}
