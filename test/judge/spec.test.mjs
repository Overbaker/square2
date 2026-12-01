import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { toolTreeSha256 } from '../../src/base/tool-tree.mjs';
import { policyDigest } from '../../src/judge/digest.mjs';
import { ENGINE_ID, cleanup, createRepo, tempDir, withArchitecture } from '../support/model-fixture.mjs';
import { approval, approvalsDoc, headOf, judge, keys, policyLines, printedDigest, shown, writeGuardrails } from '../support/judge-fixture.mjs';

after(cleanup);

/** @typedef {ReturnType<typeof createRepo>} FixtureRepo */

/**
 * @param {FixtureRepo} repo
 * @param {(m: import('../support/model-fixture.mjs').ModelSpec) => void} edit
 */
function rewrite(repo, edit) {
  edit(repo.model);
  repo.write('policy', repo.model.policy);
  writeGuardrails(repo, repo.model.guardrails);
  if (repo.model.architecture) repo.write('architecture', repo.model.architecture);
}

/**
 * @param {FixtureRepo} repo
 * @returns {Record<string, any>}
 */
function engineOf(repo) {
  return /** @type {Record<string, any>} */ (repo.model.guardrails.find((g) => g.id === ENGINE_ID));
}

test('Base not fetched', async () => {
  const repo = createRepo();
  const result = await judge(repo, 'f'.repeat(40));
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-HISTORY\] /m);
  assert.equal(result.policy, null);
});

test('Stale branch', async () => {
  const repo = createRepo((m) => { /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).state = 'observe'; });
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('src/other.ts', 'export const other = 2;\n');
  const topic = repo.commit('topic work');
  repo.git(['checkout', '-q', 'main']);
  rewrite(repo, () => { engineOf(repo).state = 'enforce'; });
  const base = repo.commit('raise to enforce');
  const result = await judge(repo, base, { head: topic });
  assert.equal(result.exitCode, 0, shown(result));
  assert.deepEqual(keys(result), []);
  assert.ok(!result.stdout.includes(`guardrails.${ENGINE_ID}.state`));
});

test('Conflict', async () => {
  const repo = createRepo();
  repo.git(['checkout', '-q', '-b', 'topic']);
  rewrite(repo, (m) => { m.policy.approvers = ['approver-topic']; });
  const topic = repo.commit('topic approver');
  repo.git(['checkout', '-q', 'main']);
  rewrite(repo, (m) => { m.policy.approvers = ['approver-main']; });
  const base = repo.commit('main approver');
  const result = await judge(repo, base, { head: topic });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-JUDGE\] .*\.square2\/policy\.json.* — Instead: merge the base into the branch/m);
});

/**
 * @param {string} dir
 * @param {Record<string, string>} files
 */
function writeTree(dir, files) {
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
}

test('Candidate replaces the tool', async () => {
  const copy = { 'bin/square2.mjs': "import '../src/main.mjs';\n", 'src/main.mjs': 'export const version = 1;\n', '.square2-vendored': '' };
  const staged = join(tempDir(), 'copy');
  writeTree(staged, copy);
  const vendored = Object.fromEntries(Object.entries(copy).map(([p, b]) => [`tools/square2/${p}`, b]));
  const repo = createRepo((m) => {
    m.policy.vendored_path = 'tools/square2';
    m.lock = { version: '0.2.0', commit: 'a'.repeat(40), tree_sha256: toolTreeSha256(staged) };
    Object.assign(m.files, vendored);
  });
  const base = headOf(repo);
  const next = join(tempDir(), 'next');
  writeTree(next, { ...copy, 'src/main.mjs': 'export const version = 2;\n' });
  repo.put('tools/square2/src/main.mjs', 'export const version = 2;\n');
  repo.write('lock', { version: '0.2.1', commit: 'b'.repeat(40), tree_sha256: toolTreeSha256(next) });
  const head = repo.commit('re-vendor');

  const fromNew = await judge(repo, base, { head, toolRoot: next });
  assert.equal(fromNew.exitCode, 2, shown(fromNew));
  assert.match(fromNew.stderr, /^\[S2-VENDOR\] /m);

  const extracted = join(tempDir(), 'extracted');
  mkdirSync(extracted);
  const tar = join(tempDir(), 'base.tar');
  repo.git(['archive', '--format=tar', `--output=${tar}`, `${base}:tools/square2`]);
  const untar = spawnSync('tar', ['-xf', tar, '-C', extracted], { encoding: 'utf8' });
  assert.equal(untar.status, 0, untar.stderr);
  const fromBase = await judge(repo, base, { head, toolRoot: extracted });
  assert.equal(fromBase.exitCode, 1, shown(fromBase));
  assert.deepEqual(keys(fromBase), ['file .square2/lock.json', 'file tools/square2/src/main.mjs']);
});

test('Reason reworded', async () => {
  const repo = createRepo(withArchitecture);
  const base = headOf(repo);
  rewrite(repo, (m) => {
    engineOf(repo).law = 'Application code never imports the vendor package, directly or not.';
    /** @type {Record<string, any>} */ (m.architecture).units[0].why = 'the application, reworded';
    /** @type {Record<string, any>} */ (m.architecture).edges.forbid[0].why = 'reworded too';
  });
  repo.commit('reword');
  const result = await judge(repo, base);
  assert.notEqual(result.headSha, base);
  assert.equal(result.exitCode, 0, shown(result));
  assert.deepEqual(keys(result), []);
});

test('Protected list narrowed', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['.square2/**', 'scripts/**'];
    m.files['scripts/check.sh'] = 'echo check\n';
  });
  const base = headOf(repo);
  rewrite(repo, (m) => { m.policy.protected = ['.square2/**']; });
  repo.commit('narrow');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['policy.protected']);
  assert.deepEqual(policyLines(result), ['[S2-POLICY] policy.protected — Instead: keep the constraint, or get an approval at the base']);
});

test('Demotion', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  rewrite(repo, () => { engineOf(repo).state = 'observe'; });
  repo.commit('demote');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), [`guardrails.${ENGINE_ID}.state`]);
  assert.deepEqual(result.policy?.changes, [[`guardrails.${ENGINE_ID}.state`, 'enforce', 'observe']]);
});

test('Promotion', async () => {
  const repo = createRepo((m) => { /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).state = 'observe'; });
  const base = headOf(repo);
  rewrite(repo, () => { engineOf(repo).state = 'enforce'; });
  repo.commit('promote');
  const result = await judge(repo, base);
  assert.notEqual(result.headSha, base);
  assert.equal(result.exitCode, 0, shown(result));
  assert.deepEqual(keys(result), []);
});

test('Baseline entry added', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  const fp = fingerprint(ENGINE_ID, 'src/app.ts', 'vendor');
  const entry = { fingerprint: fp, guardrail: ENGINE_ID, path: 'src/app.ts', subject: 'vendor', count: 1 };
  repo.write('baseline', { schema_version: 2, entries: [entry] });
  repo.commit('grow the baseline');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(result.policy?.changes, [[`baseline.${fp}`, null, entry]]);
});

test('Executable bit', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['.square2/**', 'scripts/**'];
    m.files['scripts/check.sh'] = 'echo check\n';
  });
  const base = headOf(repo);
  repo.git(['update-index', '--chmod=+x', 'scripts/check.sh']);
  repo.commit('make it executable');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['file scripts/check.sh']);
  const [, before, after_] = /** @type {[string, any, any]} */ (result.policy?.changes[0]);
  assert.equal(before.mode, '100644');
  assert.equal(after_.mode, '100755');
  assert.equal(before.oid, after_.oid);
});

test('Script redefined', async () => {
  const repo = createRepo((m) => {
    m.policy.watched = ['package.json#/scripts/test'];
    m.files['package.json'] = '{ "scripts": { "test": "node --test", "lint": "eslint ." } }\n';
  });
  const base = headOf(repo);
  repo.put('package.json', '{ "scripts": { "test": "node --test || true", "lint": "eslint ." } }\n');
  repo.commit('redefine the test script');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(result.policy?.changes, [['watched package.json#/scripts/test', 'node --test', 'node --test || true']]);
  repo.put('package.json', '{\n  "scripts": {\n    "lint": "eslint src",\n    "test": "node --test || true"\n  }\n}\n');
  repo.commit('only another script and the layout change');
  const second = await judge(repo, base);
  assert.deepEqual(keys(second), ['watched package.json#/scripts/test']);
});

/**
 * A topic branch that demotes the engine guardrail, its digest, and the base it started from.
 * @returns {Promise<{ repo: FixtureRepo, base: string, topic: string, digest: string }>}
 */
async function demotionBranch() {
  const repo = createRepo();
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  rewrite(repo, () => { engineOf(repo).state = 'demoted'; });
  const topic = repo.commit('demote');
  repo.git(['checkout', '-q', 'main']);
  const first = await judge(repo, base, { head: topic });
  assert.equal(first.exitCode, 1, shown(first));
  return { repo, base, topic, digest: /** @type {string} */ (printedDigest(first)) };
}

test('Approved', async () => {
  const { repo, topic, digest } = await demotionBranch();
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A-DEMOTE' })]));
  const base = repo.commit('approve the demotion first');
  const result = await judge(repo, base, { head: topic });
  assert.equal(result.exitCode, 0, shown(result));
  assert.equal(printedDigest(result), digest);
  assert.match(result.stdout, /^policy_approval: A-DEMOTE by approver-one$/m);
  assert.equal(result.policy?.approval, 'A-DEMOTE');
});

test('Approval only in the candidate', async () => {
  const { repo, base, topic, digest } = await demotionBranch();
  repo.git(['checkout', '-q', 'topic']);
  repo.write('approvals', approvalsDoc([approval(digest)]));
  const withApproval = repo.commit('the branch approves itself');
  assert.notEqual(withApproval, topic);
  const result = await judge(repo, base, { head: withApproval });
  assert.equal(result.exitCode, 1, shown(result));
  assert.equal(printedDigest(result), digest);
  assert.equal(result.policy?.approval, null);
});

test('Added and removed entries', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  const fp = fingerprint(ENGINE_ID, 'src/app.ts', 'vendor');
  repo.write('baseline', { schema_version: 2, entries: [{ fingerprint: fp, guardrail: ENGINE_ID, path: 'src/app.ts', subject: 'vendor', count: 1 }] });
  writeGuardrails(repo, repo.model.guardrails.filter((g) => g.id !== 'S2-TESTS-RUN'));
  repo.commit('one added, one removed');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  const changes = result.policy?.changes ?? [];
  assert.ok(changes.some(([, before]) => before === null));
  assert.ok(changes.some(([, , after_]) => after_ === null));
  assert.equal(printedDigest(result), policyDigest(changes));
  assert.doesNotMatch(result.stderr, /S2-TOOL/);
  assert.equal(policyDigest([['k', undefined, 1], ['k2', 1, undefined]]), policyDigest([['k', null, 1], ['k2', 1, null]]));
});

test('First adoption', async () => {
  const repo = createRepo();
  const withModel = headOf(repo);
  repo.remove('.square2');
  const base = repo.commit('before the model');
  repo.git(['checkout', withModel, '--', '.square2']);
  repo.commit('adopt');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 0, shown(result));
  assert.match(result.stdout, /^\[S2-ADOPTION\] /m);
  assert.equal(result.policy?.adoption, true);
  assert.deepEqual(result.policy?.changes, []);
});

test('Model removed', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.remove('.square2');
  const topic = repo.commit('remove the model');
  repo.git(['checkout', '-q', 'main']);
  const result = await judge(repo, base, { head: topic });
  assert.equal(result.exitCode, 1, shown(result));
  assert.equal(result.policy?.adoption, false);
  const digest = /** @type {string} */ (printedDigest(result));
  assert.ok(keys(result).includes('policy'));
  assert.ok(keys(result).includes(`guardrails.${ENGINE_ID}`));
  repo.write('approvals', approvalsDoc([approval(digest, { id: 'A-REMOVE' })]));
  const approvedBase = repo.commit('approve the removal');
  const approved = await judge(repo, approvedBase, { head: topic });
  assert.equal(approved.exitCode, 0, shown(approved));
  assert.equal(approved.policy?.approval, 'A-REMOVE');
});

test('Version jump', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  repo.write('policy', { ...repo.model.policy, schema_version: 3 });
  repo.commit('a format this tool does not know');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-JUDGE\] \.square2\/policy\.json of the candidate has schema_version 3.* — Instead: first land a version of the tool that reads both versions/m);
});

test('two runs on the same two revisions give the same bytes, and no line holds an absolute path', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['.square2/**', 'scripts/**'];
    m.files['scripts/check.sh'] = 'echo check\n';
  });
  const base = headOf(repo);
  rewrite(repo, (m) => { m.policy.protected = ['.square2/**']; engineOf(repo).state = 'observe'; });
  repo.put('scripts/check.sh', 'echo changed\n');
  repo.commit('weaker');
  const one = await judge(repo, base);
  const two = await judge(repo, base);
  assert.equal(one.stdout, two.stdout);
  assert.equal(one.stderr, two.stderr);
  for (const text of [one.stdout, one.stderr, JSON.stringify(one.policy)]) {
    assert.ok(!text.includes(repo.root), text);
    assert.ok(!text.includes(tempDir().split('/').slice(0, -1).join('/')), text);
  }
});

test('a base whose model is invalid gives exit 2 and the lines of the base model', async () => {
  const repo = createRepo();
  repo.put('.square2/policy.json', '{ "broken": true }\n');
  const base = repo.commit('break the base model');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-MODEL\] \.square2\/policy\.json /m);
  assert.equal(result.policy, null);
});

test('a candidate whose model is invalid gives exit 2 with its [S2-MODEL] lines', async () => {
  const repo = createRepo();
  const base = headOf(repo);
  repo.put('.square2/guardrails.json', '{\n  "schema_version": 2,\n  "guardrails": [ {} ]\n}\n');
  repo.commit('break the candidate model');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-MODEL\] \.square2\/guardrails\.json /m);
});

test('a base without the base option is refused', async () => {
  const repo = createRepo();
  const result = await judge(repo, '');
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-USAGE\] /m);
});
