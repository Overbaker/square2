import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { toolTreeSha256 } from '../../src/base/tool-tree.mjs';
import { policyDigest } from '../../src/judge/digest.mjs';
import { EMPTY_MODEL_DIGEST } from '../../src/judge/index.mjs';
import { modelChanges } from '../../src/judge/ratchet.mjs';
import { loadModelAt, modelDigest } from '../../src/model/load.mjs';
import { ENGINE_ID, TODAY, cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';
import { approval, approvalsDoc, headOf, judge, keys, shown, writeGuardrails } from '../support/judge-fixture.mjs';
import { ABSENT, setAt } from '../support/judge-marks.mjs';
import { fullModel, ratchetModel } from '../support/judge-model.mjs';

after(cleanup);

const WATCHED = 'package.json#/scripts/test';

for (const wider of ['package.json#/scripts/*', 'package.json#/**', 'package.json#/scripts/tes?']) {
  test(`a watched value replaced by ${wider} is a change, and so is the next change of the script`, async () => {
    const repo = createRepo((m) => {
      m.policy.watched = [WATCHED];
      m.files['package.json'] = '{ "scripts": { "test": "node --test" } }\n';
    });
    const base = headOf(repo);
    repo.write('policy', { ...repo.model.policy, watched: [wider] });
    const replaced = repo.commit('watch another pointer');
    const first = await judge(repo, base, { head: replaced });
    assert.equal(first.exitCode, 1, shown(first));
    assert.deepEqual(keys(first), ['policy.watched']);
    repo.put('package.json', '{ "scripts": { "test": "true" } }\n');
    const redefined = repo.commit('redefine the script');
    const second = await judge(repo, base, { head: redefined });
    assert.deepEqual(keys(second), ['policy.watched', `watched ${WATCHED}`]);
  });
}

test('lists that hold no globs are compared by their members: approvers, ids, names', () => {
  const model = ratchetModel(fullModel());
  /** @param {Array<string | number>} path @param {unknown} value */
  const changed = (path, value) => modelChanges(model, setAt(model, path, value)).map((c) => c[0]);
  assert.deepEqual(changed(['policy', 'approvers'], ['approver-*']), ['policy.approvers']);
  assert.deepEqual(changed(['policy', 'approvers'], ['approver-one']), []);
  assert.deepEqual(changed(['architecture', 'layers', 0, 'may_import'], ['l*']), ['architecture.layers.app.may_import']);
  assert.deepEqual(changed(['architecture', 'units', 0, 'member_of'], ['p*']), ['architecture.units.unit-app.member_of']);
  assert.deepEqual(changed(['architecture', 'reserved', 0, 'exclude'], ['*.md']), ['architecture.reserved.migrations.exclude']);
  assert.deepEqual(changed(['architecture', 'stores', 0, 'writers'], ['zone-app-*']), ['architecture.stores.cache.writers']);
  assert.deepEqual(changed(['policy', 'protected'], ['scripts/**', 'tools/**']), []);
});

test('$schema and schema_version count inside free maps and options; only the top level of a model file ignores them', () => {
  const model = ratchetModel(fullModel());
  const index = model.guardrails.findIndex((g) => g.id === ENGINE_ID);
  const places = [
    [['architecture', 'journeys', 'hermetic_tests', '$schema'], ['test/**'], 'architecture.journeys.hermetic_tests.$schema'],
    [['guardrails', index, 'check', 'options', 'schema_version'], 1, `guardrails.${ENGINE_ID}.check.options.schema_version`],
    [['architecture', 'edges', 'forbid', 0, 'extension', '$schema'], 'x', `architecture.edges.forbid.${ENGINE_ID}.extension.$schema`],
  ];
  for (const [path, value, key] of /** @type {Array<[Array<string | number>, unknown, string]>} */ (places)) {
    const withKey = setAt(model, path, value);
    assert.deepEqual(modelChanges(withKey, setAt(withKey, path, ABSENT)).map((c) => c[0]), [key]);
  }
  assert.deepEqual(modelChanges(model, setAt(setAt(model, ['architecture', '$schema'], 'other'), ['review', 'schema_version'], 3)), []);
  assert.deepEqual(modelChanges(model, setAt(setAt(model, ['policy', '$schema'], ABSENT), ['architecture', 'schema_version'], ABSENT)), []);
});

test('the configuration file that the base names for an engine is protected', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['scripts/**'];
    m.policy.engines = { eslint: { config: 'lint/config.mjs' } };
    m.files['lint/config.mjs'] = 'export default [{ rules: { eqeqeq: "error" } }];\n';
  });
  const base = headOf(repo);
  repo.put('lint/config.mjs', 'export default [];\n');
  repo.commit('empty the lint configuration');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['file lint/config.mjs']);
});

/**
 * @param {Record<string, string>} files
 * @returns {string} a directory with the files
 */
function toolCopy(files) {
  const dir = join(tempDir(), 'tool');
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

test('the lock file is protected also when no glob of the policy matches it', async () => {
  const tool = toolCopy({ 'bin/square2.mjs': 'export {};\n' });
  const repo = createRepo((m) => {
    m.policy.protected = ['scripts/**'];
    m.lock = { version: '0.2.0', commit: 'a'.repeat(40), tree_sha256: toolTreeSha256(tool) };
  });
  const base = headOf(repo);
  repo.write('lock', { version: '0.2.1', commit: 'a'.repeat(40), tree_sha256: toolTreeSha256(tool) });
  repo.commit('another version in the lock');
  const result = await judge(repo, base, { toolRoot: tool });
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['file .square2/lock.json']);
});

test('the files of a command guardrail are protected in every written form, also when no glob matches them', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['docs/**'];
    m.guardrails.push({
      id: 'S2-RUN-SCRIPT', kind: 'engine', state: 'proposed', layer: 'gate', class: 'invariant', level: 2, owner: 'team-core', law: 'The scripts find nothing.', proof: null,
      check: { engine: 'command', options: { argv: ['node', 'scripts/a.mjs', '{root}/scripts/b.mjs', '{repo}/scripts/c.mjs', '--flag'] } }, scope: ['src/**'], instead: 'fix it',
    });
    for (const name of ['a', 'b', 'c', 'd']) m.files[`scripts/${name}.mjs`] = 'export {};\n';
  });
  const base = headOf(repo);
  for (const name of ['a', 'b', 'c', 'd']) repo.put(`scripts/${name}.mjs`, 'process.exit(0);\n');
  repo.commit('change the scripts');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['file scripts/a.mjs', 'file scripts/b.mjs', 'file scripts/c.mjs']);
});

for (const [what, edit] of /** @type {Array<[string, (repo: ReturnType<typeof createRepo>) => void]>} */ ([
  ['deleted', (repo) => repo.remove('package.json')],
  ['made invalid', (repo) => repo.put('package.json', '{ "scripts": { "test": \n')],
])) {
  test(`a watched JSON file that is ${what} loses its value`, async () => {
    const repo = createRepo((m) => {
      m.policy.watched = [WATCHED];
      m.files['package.json'] = '{ "scripts": { "test": "node --test" } }\n';
    });
    const base = headOf(repo);
    edit(repo);
    repo.commit(what);
    const result = await judge(repo, base);
    assert.equal(result.exitCode, 1, shown(result));
    assert.deepEqual(result.policy?.changes, [[`watched ${WATCHED}`, 'node --test', null]]);
  });
}

test('of two approvals that match, the one with the lower id is named', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, state: 'observe' } : g)));
  const topic = repo.commit('demote');
  const digest = /** @type {string} */ ((await judge(repo, base, { head: topic })).policy?.digest);
  repo.git(['checkout', '-q', 'main']);
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A-2', approver: 'approver-one' }), approval(digest, { id: 'A-1', approver: 'approver-one' })]));
  const approved = repo.commit('two approvals');
  const result = await judge(repo, approved, { head: topic });
  assert.equal(result.exitCode, 0, shown(result));
  assert.equal(result.policy?.approval, 'A-1');
  assert.match(result.stdout, /^policy_approval: A-1 by approver-one$/m);
});

test('a lock of the base that is a link, or that names no tree hash, is [S2-VENDOR]', async () => {
  const tool = toolCopy({ 'bin/square2.mjs': 'export {};\n' });
  const linked = createRepo();
  writeFileSync(join(linked.root, 'lock-target.json'), `${JSON.stringify({ version: '0.2.0', commit: 'a'.repeat(40), tree_sha256: toolTreeSha256(tool) }, null, 2)}\n`);
  symlinkSync('../lock-target.json', join(linked.root, '.square2/lock.json'));
  linked.git(['add', '-A']);
  const linkedBase = linked.commit('a linked lock');
  const one = await judge(linked, linkedBase, { toolRoot: tool });
  assert.equal(one.exitCode, 2, shown(one));
  assert.match(one.stderr, /^\[S2-VENDOR\] \.square2\/lock\.json of the base /m);

  const hashless = createRepo((m) => { m.lock = /** @type {any} */ ({ version: '0.2.0', commit: 'a'.repeat(40) }); });
  const two = await judge(hashless, headOf(hashless), { toolRoot: tool });
  assert.equal(two.exitCode, 2, shown(two));
  assert.match(two.stderr, /^\[S2-VENDOR\] \.square2\/lock\.json of the base names no tree_sha256/m);
});

test('the result holds the digest of the base model and, on exit 2, the diagnostic lines sorted', async () => {
  assert.equal(EMPTY_MODEL_DIGEST, modelDigest({ policy: {}, guardrails: [], architecture: null }));
  const repo = createRepo();
  const base = headOf(repo);
  const at = await loadModelAt(repo.root, base, { today: TODAY });
  writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, state: 'observe' } : g)));
  const weaker = repo.commit('weaker');
  const ok = await judge(repo, base, { head: weaker });
  assert.equal(ok.modelDigest, at.model?.digest);
  assert.deepEqual(ok.diagnostics, []);

  const unknown = await judge(repo, 'f'.repeat(40));
  assert.equal(unknown.modelDigest, EMPTY_MODEL_DIGEST);
  assert.deepEqual(unknown.diagnostics, [unknown.stderr.trim()]);

  repo.put('.square2/guardrails.json', '{\n  "schema_version": 2,\n  "guardrails": [\n    {},\n    {\n      "id": "x"\n    }\n  ]\n}\n');
  const broken = repo.commit('an invalid candidate');
  const invalid = await judge(repo, base, { head: broken });
  assert.equal(invalid.exitCode, 2, shown(invalid));
  assert.equal(invalid.modelDigest, at.model?.digest);
  assert.ok(invalid.diagnostics.length >= 2);
  assert.deepEqual(invalid.diagnostics, [...invalid.diagnostics].sort());
  assert.ok(invalid.diagnostics.every((l) => /^\[S2-[A-Z0-9-]+\] /.test(l)));
  assert.match(invalid.stderr, /^square2 judge: the model of the candidate/);

  repo.remove('.square2');
  const none = repo.commit('no model');
  const adoption = await judge(repo, none, { head: none });
  assert.equal(adoption.policy?.adoption, true);
  assert.equal(adoption.modelDigest, EMPTY_MODEL_DIGEST);
});

test('a date of the run that is no date YYYY-MM-DD is [S2-USAGE]', async () => {
  const repo = createRepo((m) => {
    m.exceptions = { schema_version: 2, exceptions: [{ id: 'E-1', guardrail: ENGINE_ID, scope: 'src/legacy/**', reason: 'r', owner: 'o', adr: 'a', created_at: '2026-11-01', expires_at: '2026-12-01' }] };
  });
  for (const today of ['tomorrow', '2026-1-5', '']) {
    const result = await judge(repo, headOf(repo), { today });
    assert.equal(result.exitCode, 2, `${today}: ${shown(result)}`);
    assert.match(result.stderr, /^\[S2-USAGE\] /m);
  }
});

test('a root that is no git repository, or does not exist, is [S2-TOOL] without an absolute path', async () => {
  const plain = tempDir('square2-judge-plain-');
  const missing = join(plain, 'missing');
  for (const root of [plain, missing]) {
    const result = await judge(/** @type {any} */ ({ root }), 'HEAD');
    assert.equal(result.exitCode, 2, shown(result));
    assert.match(result.stderr, /^\[S2-TOOL\] the root of the judge is no git repository/m);
    assert.ok(!result.stderr.includes(plain), result.stderr);
  }
  rmSync(plain, { recursive: true, force: true });
});

test('the digest cannot throw for values whose type test or key list throws', () => {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  const keyless = new Proxy({}, { ownKeys() { throw new Error('no keys'); } });
  const lengthless = new Proxy([1], { get(t, k) { if (k === 'length') throw new Error('no length'); return Reflect.get(t, k); } });
  const getter = { get value() { throw new Error('no value'); } };
  assert.equal(policyDigest([['a', proxy, keyless], ['b', lengthless, getter]]), policyDigest([['a', null, null], ['b', null, { value: null }]]));
  assert.match(policyDigest(proxy), /^[0-9a-f]{64}$/);
  assert.match(policyDigest([proxy, lengthless]), /^[0-9a-f]{64}$/);
});
