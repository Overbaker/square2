import { compareStrings } from '../base/canonical-json.mjs';

/** @typedef {import('../model/evidence.mjs').Approval} Approval */

/**
 * Where the judge reads the approval entries, as the base's policy says: `candidate` when the
 * field holds that value, else `base`. The candidate's policy is never asked.
 * @param {{ policy: Record<string, any> } | null} base the model of the base
 * @returns {'base' | 'candidate'}
 */
export function approvalSource(base) {
  return base !== null && base.policy.approval_source === 'candidate' ? 'candidate' : 'base';
}

/**
 * The approval that admits a list of changes with this digest: an entry whose `policy_digest` is
 * the digest and whose approver is one of the base's `policy.approvers`. The entries come from the
 * base's `approvals.json`, or from the candidate's when the base's `policy.approval_source` is
 * `candidate`. A candidate without a model (the change removes it) has no entries of its own, so
 * then the entries of the base count, as under `base`. The approvers and the source always come
 * from the base. With several, the first by id.
 * @param {{ policy: Record<string, any>, evidence: { approvals: readonly Approval[] } } | null} base the model of the base
 * @param {string} digest
 * @param {{ evidence: { approvals: readonly Approval[] } } | null} [candidate] the model of the candidate
 * @returns {Approval | null}
 */
export function admittingApproval(base, digest, candidate = null) {
  if (base === null) return null;
  const approvers = new Set(Array.isArray(base.policy.approvers) ? base.policy.approvers : []);
  const entries = approvalSource(base) === 'candidate' && candidate !== null ? candidate.evidence.approvals : base.evidence.approvals;
  const matching = entries
    .filter((a) => a.policy_digest === digest && approvers.has(a.approver))
    .sort((a, b) => compareStrings(a.id, b.id));
  return matching[0] ?? null;
}
