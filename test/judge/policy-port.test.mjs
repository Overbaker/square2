import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { lostCoverage, modelChanges } from '../../src/judge/ratchet.mjs';
import { BUILTIN_ID, ENGINE_ID, cleanup, createRepo } from '../support/model-fixture.mjs';
import { approval, approvalsDoc, headOf, judge, keys, policyLines, printedDigest, shown, writeGuardrails } from '../support/judge-fixture.mjs';
import { fullModel, ratchetModel } from '../support/judge-model.mjs';

after(cleanup);

const INSTEAD = 'Instead: keep the constraint, or get an approval at the base';

/**
 * @param {(m: Record<string, any>) => void} edit
 * @param {(m: Record<string, any>) => void} [prepare]
 * @returns {string[]} the keys of the changes from the full model, prepared, to the edited copy
 */
function changesOf(edit, prepare) {
  const before = ratchetModel(fullModel());
  if (prepare) prepare(before);
  const next = structuredClone(before);
  edit(next);
  return modelChanges(before, next).map((c) => c[0]);
}

test('schema distinguishes permissions, obligations, ordered commands and descriptive text', () => {
  const why = (/** @type {string} */ w) => ({ why: w, decided_by: 'docs/decisions.md#layout' });
  /** @type {Array<[string, (m: Record<string, any>) => void, boolean, ((m: Record<string, any>) => void)?]>} */
  const rows = [
    ['why', (m) => { m.architecture.units[0].why += ' reason'; }, false],
    ['anchors', (m) => { m.policy.anchors.push('docs/other.md'); }, true],
    ['writers', (m) => { m.architecture.stores[0].writers.push('zone-app-entry'); }, true],
    ['schema', (m) => { m.architecture.stores[0].schema.push('db/**/*.sql'); }, true],
    ['paths', (m) => { m.architecture.zones[0].paths.push('other/**'); }, true],
    ['entrypoints', (m) => { m.architecture.units[0].entrypoints['./extra'] = 'zone-app-entry'; }, true],
    ['new vendored zone', (m) => { m.architecture.zones.push({ id: 'zone-extra', unit: 'unit-app', role: 'vendored', paths: ['src/vendor/**'], ...why('copied code') }); }, true],
    ['new adapter zone', (m) => { m.architecture.zones.push({ id: 'zone-extra', unit: 'unit-app', role: 'adapter', paths: ['src/extra/**'], ...why('an adapter') }); }, true],
    ['keyed patterns', (m) => { m.architecture.generated_marker.patterns[0].files = []; }, true],
    ['reordered patterns', (m) => { m.architecture.generated_marker.patterns.reverse(); }, false],
    ['checkout', (m) => { m.architecture.registries[1].inputs = 'checkout'; }, true],
    ['added evidence', (m) => { m.architecture.units[0].failure_commit = '1234567'; }, false],
    ['larger window', (m) => { m.architecture.generated_marker.lines++; }, false],
    ['smaller window', (m) => { m.architecture.generated_marker.lines--; }, true],
    ['activation', (m) => { m.architecture.journeys.status = 'active'; }, false, (m) => { m.architecture.journeys.status = 'planned'; }],
    ['rules command', (m) => { m.policy.engines.eslint.command.push('--extra'); }, true],
    ['ordered generator', (m) => { m.architecture.registries[0].generator.argv.reverse(); }, true],
    ['new prefix interpretation', (m) => { m.architecture.reserved[0].prefix_pattern = '^([1-9])'; }, true],
    ['reserved exclude', (m) => { m.architecture.reserved[0].exclude.push('NOTES.md'); }, true],
    ['layer permission', (m) => { m.architecture.layers[1].may_import.push('app'); }, true],
    ['registry removal', (m) => { m.architecture.registries.pop(); }, true],
  ];
  for (const [name, edit, weakening, prepare] of rows) {
    assert.equal(changesOf(edit, prepare).length > 0, weakening, name);
  }
});

test('P4 compares random coverage and permission lists against concrete paths', () => {
  const patterns = ['**', 'lib/**', 'lib/sub/**', 'lib/one', 'libs/one', 'doc/one'];
  const paths = ['lib/one', 'lib/other', 'lib/sub/x', 'libs/one', 'doc/one', 'else'];
  /** @param {string[]} globs @param {string} p */
  const contains = (globs, p) => globs.some((g) => g === '**' || g === p || (g.endsWith('/**') && p.startsWith(g.slice(0, -2))));
  const subset = fc.subarray(patterns);
  fc.assert(fc.property(subset, subset, (a, b) => {
    const loss = paths.some((p) => contains(a, p) && !contains(b, p));
    const gain = paths.some((p) => contains(b, p) && !contains(a, p));
    const base = ratchetModel(fullModel());
    const covered = modelChanges({ ...base, policy: { ...base.policy, protected: a } }, { ...base, policy: { ...base.policy, protected: b } });
    const permitted = modelChanges({ ...base, policy: { ...base.policy, anchors: a } }, { ...base, policy: { ...base.policy, anchors: b } });
    assert.equal(covered.length > 0, loss);
    assert.equal(permitted.length > 0, gain);
  }), { numRuns: 400, seed: 74351 });
  assert.equal(lostCoverage(['a.ts'], ['{a,b}.ts']), true);
  assert.equal(lostCoverage(['*.ts'], ['?.ts']), true);
  assert.equal(lostCoverage(['a.ts'], ['*.ts']), false);
});

test('approval binds the base record to the exact change, including the bytes of a protected file', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['.square2/**', 'checks/**', 'tools/kit/**'];
    m.files['checks/one.mjs'] = 'a\n';
    m.files['tools/kit/run.mjs'] = 'run\n';
  });
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('checks/one.mjs', 'changed\n');
  const changed = repo.commit('change a protected file');
  const first = await judge(repo, base, { head: changed });
  assert.equal(first.exitCode, 1, shown(first));
  assert.deepEqual(keys(first), ['file checks/one.mjs']);
  const digest = /** @type {string} */ (printedDigest(first));

  repo.git(['checkout', '-q', 'main']);
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A' })]));
  const approvedBase = repo.commit('prior review of the exact change');
  assert.equal((await judge(repo, approvedBase, { head: changed })).exitCode, 0);

  repo.git(['checkout', '-q', 'topic']);
  repo.put('checks/one.mjs', 'changed again\n');
  const again = repo.commit('change it again');
  assert.equal((await judge(repo, approvedBase, { head: again })).exitCode, 1);
  repo.put('checks/one.mjs', 'changed\n');
  repo.put('tools/kit/new.mjs', 'new\n');
  const extra = await judge(repo, approvedBase, { head: repo.commit('the same change and one more file') });
  assert.equal(extra.exitCode, 1, shown(extra));
  assert.match(extra.stdout, /tools\/kit\/new\.mjs/);
});

test('the judge reads both trees itself: renames, guardrail loss and protected files', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['.square2/**', 'tools/kit/**', 'rules/**'];
    m.files['tools/kit/run.mjs'] = 'run\n';
    m.files['rules/edges.txt'] = 'edges\n';
  });
  const base = headOf(repo);
  repo.git(['mv', 'tools/kit/run.mjs', 'renamed.mjs']);
  writeGuardrails(repo, repo.model.guardrails.filter((g) => g.id !== BUILTIN_ID));
  repo.put('rules/edges.txt', 'different\n');
  repo.commit('rename, drop and edit');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['file rules/edges.txt', 'file tools/kit/run.mjs', `guardrails.${BUILTIN_ID}`]);
  const run = result.policy?.changes.find((c) => c[0] === 'file tools/kit/run.mjs');
  assert.equal(run?.[2], null);
});

test('a state change is a policy change: demoting a built-in check or an enforced guardrail needs an approval at the base, and a promotion needs none', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  /** @param {Record<string, string>} states */
  const withStates = (states) => repo.model.guardrails.map((g) => ({ ...g, state: states[g.id] ?? g.state }));
  for (const [id, state] of [[BUILTIN_ID, 'demoted'], [ENGINE_ID, 'demoted'], [BUILTIN_ID, 'retired']]) {
    writeGuardrails(repo, withStates({ [id]: state }));
    const head = repo.commit(`${id} ${state}`);
    const result = await judge(repo, base, { head });
    assert.equal(result.exitCode, 1, `${id} ${state}: ${shown(result)}`);
    assert.deepEqual(policyLines(result), [`[S2-POLICY] guardrails.${id}.state — ${INSTEAD}`], `${id} ${state}`);
  }
  repo.git(['checkout', '-q', '-b', 'demote', base]);
  writeGuardrails(repo, withStates({ [BUILTIN_ID]: 'demoted' }));
  const demote = repo.commit('demote the built-in check');
  const digest = /** @type {string} */ (printedDigest(await judge(repo, base, { head: demote })));
  repo.git(['checkout', '-q', 'main']);
  repo.git(['reset', '-q', '--hard', base]);
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A-DEMOTE' })]));
  const approvedBase = repo.commit('reviewed approval of the demotion, before the demotion lands');
  const approved = await judge(repo, approvedBase, { head: demote });
  assert.equal(approved.exitCode, 0, shown(approved));
  assert.match(approved.stdout, /^policy_approval: A-DEMOTE by approver-one$/m);

  writeGuardrails(repo, withStates({ [BUILTIN_ID]: 'proposed', [ENGINE_ID]: 'observe' }));
  const lower = repo.commit('a base with a proposed check and a guardrail in observe');
  writeGuardrails(repo, withStates({}));
  repo.commit('promote both');
  const promoted = await judge(repo, lower);
  assert.equal(promoted.exitCode, 0, shown(promoted));
  assert.deepEqual(keys(promoted), []);
});

test('the judge merges into the base and requires commits and regular model files', async () => {
  const repo = createRepo();
  repo.git(['checkout', '-q', '-b', 'upstream']);
  repo.put('tools/kit/upstream.mjs', 'upstream\n');
  repo.commit('upstream');
  repo.git(['checkout', '-q', '--detach', 'HEAD^']);
  const merged = await judge(repo, 'upstream');
  assert.equal(merged.exitCode, 0, shown(merged));
  for (const base of ['HEAD^{tree}', 'missing', '--all']) {
    const result = await judge(repo, base);
    assert.equal(result.exitCode, 2, `${base}: ${shown(result)}`);
    assert.match(result.stderr, /^\[S2-HISTORY\] /m);
  }
  repo.git(['checkout', '-q', 'main']);
  const regular = headOf(repo);
  renameSync(join(repo.root, '.square2/policy.json'), join(repo.root, 'real.json'));
  symlinkSync('../real.json', join(repo.root, '.square2/policy.json'));
  repo.git(['add', '-A']);
  const linked = repo.commit('the policy is a link');
  const linkedHead = await judge(repo, regular, { head: linked });
  assert.equal(linkedHead.exitCode, 2, shown(linkedHead));
  assert.match(linkedHead.stderr, /^\[S2-MODEL\] \.square2\/policy\.json is not a regular file/m);
  const linkedBase = await judge(repo, linked, { head: linked });
  assert.equal(linkedBase.exitCode, 2, shown(linkedBase));
  assert.match(linkedBase.stderr, /^\[S2-MODEL\] \.square2\/policy\.json is not a regular file/m);
});

test('adoption: a base without a model admits the model it introduces, evidence included', async () => {
  const repo = createRepo();
  const withModel = headOf(repo);
  repo.remove('.square2');
  const base = repo.commit('before introduction');
  repo.git(['checkout', withModel, '--', '.square2']);
  const fp = fingerprint(ENGINE_ID, 'src/app.ts', 'vendor');
  repo.write('baseline', { schema_version: 2, entries: [{ fingerprint: fp, guardrail: ENGINE_ID, path: 'src/app.ts', subject: 'vendor', count: 1 }] });
  repo.commit('introduce the model with a baseline');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 0, shown(result));
  assert.equal(result.policy?.adoption, true);
  assert.match(result.stdout, /^\[S2-ADOPTION\] /m);
});

test('journeys: status, test files and hermetic test globs are policy; their reasons are not', () => {
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.status = 'planned'; }), ['architecture.journeys.status']);
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.test_files = ['src/**/*.spec.ts']; }), ['architecture.journeys.test_files']);
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.hermetic_tests['test:unit'] = ['test/app/**/*.spec.ts']; }), ['architecture.journeys.hermetic_tests.test:unit']);
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.hermetic_tests = {}; }), ['architecture.journeys.hermetic_tests.test:unit']);
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.test_files.push('e2e/**/*.ts'); }), []);
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.hermetic_tests['test:e2e'] = ['e2e/**']; }), []);
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.why = 'reworded'; }), []);
  assert.deepEqual(changesOf((m) => { m.architecture.journeys.dir = 'docs/journeys'; }), ['architecture.journeys.dir']);
});

test('changed or removed steps of an ordered list need one approval per list', () => {
  const steps = ['node', 'gen/prepare.mjs', '--fast', '--check'];
  /** @param {Record<string, any>} m */
  const prepare = (m) => { m.architecture.registries[0].prepare = [...steps]; };
  const key = 'architecture.registries.reg-items.prepare';
  for (const edit of [
    steps.filter((s) => s !== '--fast'),
    [...steps].reverse(),
    steps.map((s) => (s === '--check' ? '--check-all' : s)),
    steps.slice(0, 1),
    [...steps, '--skip'],
  ]) {
    assert.deepEqual(changesOf((m) => { m.architecture.registries[0].prepare = edit; }, prepare), [key], JSON.stringify(edit));
  }
  assert.deepEqual(changesOf((m) => { m.architecture.registries[0].why = 'reworded'; }, prepare), []);
  assert.deepEqual(changesOf((m) => { m.architecture.registries[0].prepare = [...steps]; }, prepare), []);
});
