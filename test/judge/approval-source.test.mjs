import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { POLICY_INSTEAD, POLICY_INSTEAD_CANDIDATE } from '../../src/judge/index.mjs';
import { ENGINE_ID, cleanup, createRepo } from '../support/model-fixture.mjs';
import { approval, approvalsDoc, headOf, judge, keys, policyLines, printedDigest, shown, writeGuardrails } from '../support/judge-fixture.mjs';

after(cleanup);

/**
 * A repository whose base's policy holds this `approval_source` (none for undefined), and a
 * branch `topic` that demotes the engine guardrail.
 * @param {string | undefined} source
 */
function weakened(source) {
  const repo = createRepo((m) => { if (source !== undefined) m.policy.approval_source = source; });
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, state: 'demoted' } : g)));
  const topic = repo.commit('weaker');
  return { repo, base, topic };
}

test('candidate source: an approval in the same head admits the change and names its entry', async () => {
  const { repo, base, topic } = weakened('candidate');
  const first = await judge(repo, base, { head: topic });
  assert.equal(first.exitCode, 1, shown(first));
  assert.deepEqual(policyLines(first), [`[S2-POLICY] guardrails.${ENGINE_ID}.state — Instead: ${POLICY_INSTEAD_CANDIDATE}`]);
  const digest = /** @type {string} */ (printedDigest(first));
  assert.match(first.stderr, new RegExp(`add an entry with policy_digest ${digest} to \\.square2/approvals\\.json in this change`));
  assert.doesNotMatch(first.stderr, /on the base branch first/);

  repo.write('approvals', approvalsDoc([approval(digest)]));
  const self = repo.commit('the change carries its approval');
  const approved = await judge(repo, base, { head: self });
  assert.equal(approved.exitCode, 0, shown(approved));
  assert.equal(printedDigest(approved), digest);
  assert.match(approved.stdout, /^policy_approval: A-1 by approver-one$/m);
  assert.match(approved.stderr, /admitted by the approval A-1 of the candidate/);
  assert.equal(approved.policy?.approval, 'A-1');
});

test('no field: an approval only in the head admits nothing, and the text names the base as today', async () => {
  const { repo, base, topic } = weakened(undefined);
  const first = await judge(repo, base, { head: topic });
  const digest = /** @type {string} */ (printedDigest(first));
  repo.write('approvals', approvalsDoc([approval(digest)]));
  const self = repo.commit('the branch approves itself');
  const res = await judge(repo, base, { head: self });
  assert.equal(res.exitCode, 1, shown(res));
  assert.deepEqual(policyLines(res), [`[S2-POLICY] guardrails.${ENGINE_ID}.state — Instead: ${POLICY_INSTEAD}`]);
  assert.match(res.stderr, new RegExp(`need an approval at the base: add an entry with policy_digest ${digest} to \\.square2/approvals\\.json on the base branch first\\n$`));
});

test('base source: the value "base" keeps the rule of the base', async () => {
  const { repo, base, topic } = weakened('base');
  const digest = /** @type {string} */ (printedDigest(await judge(repo, base, { head: topic })));
  repo.write('approvals', approvalsDoc([approval(digest)]));
  const res = await judge(repo, base, { head: repo.commit('the branch approves itself') });
  assert.equal(res.exitCode, 1, shown(res));
  assert.deepEqual(policyLines(res), [`[S2-POLICY] guardrails.${ENGINE_ID}.state — Instead: ${POLICY_INSTEAD}`]);
});

test('candidate source: a matching entry already on the base admits the change', async () => {
  const { repo, base, topic } = weakened('candidate');
  const digest = /** @type {string} */ (printedDigest(await judge(repo, base, { head: topic })));
  repo.git(['checkout', '-q', 'main']);
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A-7' })]));
  const approvedBase = repo.commit('approve at the base');
  const res = await judge(repo, approvedBase, { head: topic });
  assert.equal(res.exitCode, 0, shown(res));
  assert.match(res.stdout, /^policy_approval: A-7 by approver-one$/m);
});

test('candidate source: a change that adds its own approver and approves with it is refused', async () => {
  const { repo, base } = weakened('candidate');
  repo.write('policy', { ...repo.model.policy, approvers: ['approver-one', 'intruder'] });
  const head = repo.commit('add an approver');
  const first = await judge(repo, base, { head });
  assert.equal(first.exitCode, 1, shown(first));
  assert.ok(keys(first).includes('policy.approvers'), shown(first));
  const digest = /** @type {string} */ (printedDigest(first));

  repo.write('approvals', approvalsDoc([approval(digest, { approver: 'intruder' })]));
  const self = repo.commit('the new approver approves');
  const res = await judge(repo, base, { head: self });
  assert.equal(res.exitCode, 1, shown(res));
  assert.equal(printedDigest(res), digest);
  assert.doesNotMatch(res.stdout, /policy_approval:/);

  repo.write('approvals', approvalsDoc([approval(digest, { approver: 'approver-one' })]));
  const byBase = await judge(repo, base, { head: repo.commit('an approver of the base approves') });
  assert.equal(byBase.exitCode, 0, shown(byBase));
});

test('no field: a change that sets approval_source to candidate and approves itself is refused', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.write('policy', { ...repo.model.policy, approval_source: 'candidate' });
  const head = repo.commit('switch the source');
  const first = await judge(repo, base, { head });
  assert.equal(first.exitCode, 1, shown(first));
  assert.deepEqual(keys(first), ['policy.approval_source']);
  assert.deepEqual(policyLines(first), [`[S2-POLICY] policy.approval_source — Instead: ${POLICY_INSTEAD}`]);
  const digest = /** @type {string} */ (printedDigest(first));

  repo.write('approvals', approvalsDoc([approval(digest)]));
  const res = await judge(repo, base, { head: repo.commit('the switch approves itself') });
  assert.equal(res.exitCode, 1, shown(res));
  assert.equal(printedDigest(res), digest);
});

test('candidate source: going back to base is a change that the candidate may approve', async () => {
  const repo = createRepo((m) => { m.policy.approval_source = 'candidate'; });
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  const { approval_source: _dropped, ...without } = repo.model.policy;
  repo.write('policy', without);
  const first = await judge(repo, base, { head: repo.commit('drop the field') });
  assert.equal(first.exitCode, 1, shown(first));
  assert.deepEqual(keys(first), ['policy.approval_source']);
  repo.write('approvals', approvalsDoc([approval(/** @type {string} */ (printedDigest(first)))]));
  const res = await judge(repo, base, { head: repo.commit('approve the drop') });
  assert.equal(res.exitCode, 0, shown(res));
});

test('candidate source: a head that removes the model is admitted by a matching entry of the base, and refused without one', async () => {
  const repo = createRepo((m) => { m.policy.approval_source = 'candidate'; });
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.remove('.square2/policy.json');
  const head = repo.commit('remove the model');
  const first = await judge(repo, base, { head });
  assert.equal(first.exitCode, 1, shown(first));
  assert.match(first.stderr, /on the base branch first\n$/);
  assert.ok(policyLines(first).every((l) => l.endsWith(`Instead: ${POLICY_INSTEAD}`)), shown(first));
  const digest = /** @type {string} */ (printedDigest(first));

  repo.git(['checkout', '-q', 'main']);
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A-3' })]));
  const approvedBase = repo.commit('approve the removal at the base');
  const res = await judge(repo, approvedBase, { head });
  assert.equal(res.exitCode, 0, shown(res));
  assert.match(res.stdout, /^policy_approval: A-3 by approver-one$/m);
});

test('a watched value inside approvals.json: under candidate the approval of the change does not move its digest; under base it stays a change', async () => {
  const watched = ['.square2/approvals.json#/approvals'];
  /** @param {string | undefined} source */
  const setUp = (source) => {
    const repo = createRepo((m) => {
      m.policy.watched = watched;
      m.approvals = approvalsDoc([approval('0'.repeat(64), { id: 'A-0' })]);
      if (source !== undefined) m.policy.approval_source = source;
    });
    const base = headOf(repo);
    repo.git(['checkout', '-q', '-b', 'topic']);
    writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, state: 'demoted' } : g)));
    return { repo, base, topic: repo.commit('weaker') };
  };

  const c = setUp('candidate');
  const first = await judge(c.repo, c.base, { head: c.topic });
  assert.deepEqual(keys(first), [`guardrails.${ENGINE_ID}.state`]);
  const digest = /** @type {string} */ (printedDigest(first));
  c.repo.write('approvals', approvalsDoc([approval('0'.repeat(64), { id: 'A-0' }), approval(digest)]));
  const approved = await judge(c.repo, c.base, { head: c.repo.commit('the change carries its approval') });
  assert.equal(approved.exitCode, 0, shown(approved));
  assert.equal(printedDigest(approved), digest);

  const b = setUp(undefined);
  b.repo.write('approvals', approvalsDoc([approval('0'.repeat(64), { id: 'A-0' }), approval('1'.repeat(64))]));
  const res = await judge(b.repo, b.base, { head: b.repo.commit('one more entry') });
  assert.equal(res.exitCode, 1, shown(res));
  assert.deepEqual(keys(res), [`guardrails.${ENGINE_ID}.state`, `watched ${watched[0]}`]);
});

/**
 * The shape of judge-landed: the base is the previous tip of main, the head is the new tip, a merge
 * commit that brings the change and its approval.
 * @param {string | undefined} source
 */
async function landed(source) {
  const { repo, base, topic } = weakened(source);
  const digest = /** @type {string} */ (printedDigest(await judge(repo, base, { head: topic })));
  repo.write('approvals', approvalsDoc([approval(digest)]));
  repo.commit('the change carries its approval');
  repo.git(['checkout', '-q', 'main']);
  repo.git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '-q', '--no-ff', '-m', 'land topic', 'topic']);
  const tip = headOf(repo);
  assert.notEqual(repo.git(['rev-parse', `${tip}^2`]), '');
  return judge(repo, base, { head: tip });
}

test('judge-landed: under candidate a merge commit that carries the change and its approval passes', async () => {
  const res = await landed('candidate');
  assert.equal(res.exitCode, 0, shown(res));
  assert.match(res.stdout, /^policy_approval: A-1 by approver-one$/m);
});

test('judge-landed: with no field the same merge commit is refused', async () => {
  const res = await landed(undefined);
  assert.equal(res.exitCode, 1, shown(res));
});
