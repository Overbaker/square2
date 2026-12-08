import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import fc from 'fast-check';
import { admittingApproval } from '../../src/judge/approvals.mjs';
import { policyDigest, sortChanges } from '../../src/judge/digest.mjs';
import { BUILTIN_ID, ENGINE_ID, EXTERNAL_ID, cleanup, createRepo } from '../support/model-fixture.mjs';
import { approval, approvalsDoc, headOf, judge, printedDigest, shown, writeGuardrails } from '../support/judge-fixture.mjs';

after(cleanup);

const json = fc.jsonValue({ maxDepth: 2 });
const changeLists = fc.array(fc.tuple(fc.string({ minLength: 1, maxLength: 10 }), json, json), { minLength: 1, maxLength: 6 });

/**
 * @param {Array<Record<string, any>>} approvals
 * @returns {{ policy: Record<string, any>, evidence: { approvals: any[] } }}
 */
function baseWith(approvals) {
  return { policy: { approvers: ['approver-one', 'approver-two'] }, evidence: { approvals } };
}

test('P8 an approval with digest d at the base admits exactly the lists with digest d', () => {
  fc.assert(fc.property(changeLists, fc.nat(), fc.constantFrom(0, 1, 2), json, (list, which, part, replacement) => {
    const digest = policyDigest(list);
    const base = baseWith([approval(digest, { id: 'A-1' })]);
    assert.equal(admittingApproval(base, digest)?.id, 'A-1');
    const mutated = list.map((c) => /** @type {[string, any, any]} */ ([...c]));
    const target = /** @type {[string, any, any]} */ (mutated[which % mutated.length]);
    const before = target[part];
    target[part] = part === 0 ? `${String(before)}~` : replacement;
    const same = isDeepStrictEqual(sortChanges(mutated), sortChanges(list));
    assert.equal(admittingApproval(base, policyDigest(mutated)) !== null, same);
    assert.equal(admittingApproval(baseWith([approval(digest, { approver: 'someone-else' })]), digest), null);
    assert.equal(admittingApproval(baseWith([{ ...approval(digest), policy_digest: undefined }]), digest), null);
    assert.equal(admittingApproval(null, digest), null);
  }), { numRuns: 300 });
});

test('P8 under candidate an entry of the candidate admits iff its digest matches and its approver is an approver of the base; without a candidate model the entries of the base count', () => {
  const logins = fc.constantFrom('approver-one', 'approver-two', 'intruder', 'other');
  const entries = fc.array(fc.record({ approver: logins, own: fc.boolean() }), { maxLength: 4 });
  fc.assert(fc.property(changeLists, entries, fc.array(logins, { maxLength: 4 }), entries, (list, inCandidate, candidateApprovers, atBase) => {
    const digest = policyDigest(list);
    /** @param {Array<{ approver: string, own: boolean }>} es @param {string} prefix */
    const records = (es, prefix) => es.map((e, i) => approval(e.own ? digest : '0'.repeat(64), { id: `${prefix}-${i}`, approver: e.approver }));
    const base = { policy: { approvers: ['approver-one', 'approver-two'], approval_source: 'candidate' }, evidence: { approvals: records(atBase, 'B') } };
    const candidate = { policy: { approvers: candidateApprovers, approval_source: 'base' }, evidence: { approvals: records(inCandidate, 'C') } };
    const admitting = records(inCandidate, 'C').filter((a) => a.policy_digest === digest && base.policy.approvers.includes(a.approver)).map((a) => a.id).sort();
    assert.equal(admittingApproval(base, digest, candidate)?.id ?? null, admitting[0] ?? null);
    const fromBase = records(atBase, 'B').filter((a) => a.policy_digest === digest && base.policy.approvers.includes(a.approver)).map((a) => a.id).sort();
    assert.equal(admittingApproval(base, digest, null)?.id ?? null, fromBase[0] ?? null);
    assert.equal(admittingApproval(base, digest)?.id ?? null, fromBase[0] ?? null);
    const asBase = { ...base, policy: { approvers: base.policy.approvers } };
    assert.equal(admittingApproval(asBase, digest, candidate)?.id ?? null, fromBase[0] ?? null);
    assert.equal(admittingApproval({ ...base, policy: { ...base.policy, approval_source: 'base' } }, digest, candidate)?.id ?? null, fromBase[0] ?? null);
  }), { numRuns: 300 });
});

test('P8 an approval that exists only in the candidate admits nothing; at the base it admits exactly its own list', async () => {
  const states = /** @type {const} */ (['demoted', 'retired', 'proposed']);
  await fc.assert(fc.asyncProperty(fc.constantFrom(BUILTIN_ID, ENGINE_ID, EXTERNAL_ID), fc.constantFrom(...states), async (id, state) => {
    const repo = createRepo();
    const base = headOf(repo);
    repo.git(['checkout', '-q', '-b', 'topic']);
    writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === id ? { ...g, state } : g)));
    const topic = repo.commit('weaker');
    const first = await judge(repo, base, { head: topic });
    assert.equal(first.exitCode, 1, shown(first));
    const digest = /** @type {string} */ (printedDigest(first));

    repo.write('approvals', approvalsDoc([approval(digest)]));
    const self = repo.commit('the branch approves itself');
    const selfApproved = await judge(repo, base, { head: self });
    assert.equal(selfApproved.exitCode, 1, shown(selfApproved));

    repo.git(['checkout', '-q', 'main']);
    repo.write('approvals', approvalsDoc([approval(digest)]));
    const approvedBase = repo.commit('approve at the base');
    assert.equal((await judge(repo, approvedBase, { head: topic })).exitCode, 0);

    repo.git(['checkout', '-q', 'topic']);
    writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === id ? { ...g, state, law: `${g.law} Reworded.` } : g)));
    const reworded = repo.commit('a free change on top');
    assert.equal((await judge(repo, approvedBase, { head: reworded })).exitCode, 0);
    const other = repo.model.guardrails.find((g) => g.id !== id && g.state === 'enforce');
    writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === id ? { ...g, state } : g.id === other?.id ? { ...g, state: 'observe' } : g)));
    const more = repo.commit('one more weakening');
    const extra = await judge(repo, approvedBase, { head: more });
    assert.equal(extra.exitCode, 1, shown(extra));
    cleanup();
  }), { numRuns: 4 });
});
