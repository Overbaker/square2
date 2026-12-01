import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toolTreeSha256 } from '../../src/base/tool-tree.mjs';
import { MARKER, VENDORED, verifyVendor } from '../../src/cli/vendor.mjs';
import { bin, cli, shown, simpleRepo, toolSource } from '../support/cli-fixture.mjs';
import { cleanup } from '../support/model-fixture.mjs';

after(cleanup);

const TOOL = 'tools/square2';
const TAMPERED = /^\[S2-VENDOR\] tools\/square2 tree_sha256 [0-9a-f]{64} does not match \.square2\/lock\.json [0-9a-f]{64} — Instead: /;

/** A consumer repository whose policy vendors the tool into tools/square2. */
function consumer() {
  return simpleRepo((m) => { m.policy.vendored_path = TOOL; });
}

/**
 * @param {string} root
 * @param {string[]} args
 */
function vendored(root, args) {
  return bin(args, { cwd: root, bin: join(root, TOOL, 'bin', 'square2.mjs') });
}

/**
 * @param {string} root
 * @returns {Record<string, string>}
 */
function lockOf(root) {
  return JSON.parse(readFileSync(join(root, '.square2', 'lock.json'), 'utf8'));
}

test('Version in the lock: vendor --ref <commit> copies the tool into the vendored path and writes the version of the tool itself', () => {
  const { src, sha } = toolSource({ version: '0.2.0' });
  const repo = consumer();
  const r = bin(['vendor', '--from', src, '--ref', sha], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(r.stdout, `vendored 0.2.0 (${sha}) into ${TOOL}\ntree_sha256 ${lockOf(repo.root).tree_sha256}\n`);
  const lock = lockOf(repo.root);
  assert.deepEqual(Object.keys(lock).sort(), ['commit', 'tree_sha256', 'version']);
  assert.deepEqual([lock.version, lock.commit], ['0.2.0', sha]);
  assert.equal(lock.tree_sha256, toolTreeSha256(join(repo.root, TOOL)));
  assert.equal(readFileSync(join(repo.root, '.square2', 'lock.json'), 'utf8'), `${JSON.stringify({ version: '0.2.0', commit: sha, tree_sha256: lock.tree_sha256 }, null, 2)}\n`);
  for (const name of VENDORED) assert.ok(existsSync(join(repo.root, TOOL, name)), name);
  assert.ok(existsSync(join(repo.root, TOOL, MARKER)));
  assert.ok(existsSync(join(repo.root, TOOL, 'templates', 'consumer')));
  assert.equal(existsSync(join(repo.root, TOOL, 'package.json')), false, 'only bin, src, schemas, prompts, templates and the licence');
  assert.ok(!r.stdout.includes(src), 'the output names no temporary directory');
  assert.deepEqual(verifyVendor({ root: repo.root, dir: join(repo.root, '.square2') }, join(repo.root, TOOL)), { status: 'ok' });
  const tag = toolSource({ version: '0.2.1', extra: () => {} });
  const again = bin(['vendor', '--from', tag.src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(again.code, 0, shown(again));
  assert.equal(lockOf(repo.root).version, '0.2.1');
});

test('Edited vendored file: every command of the vendored copy exits 2 with S2-VENDOR, and vendoring again repairs it', () => {
  const { src } = toolSource({ version: '0.2.0' });
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const ok = vendored(repo.root, ['check']);
  assert.equal(ok.code, 0, shown(ok));
  appendFileSync(join(repo.root, TOOL, 'src', 'base', 'clock.mjs'), '\n');
  for (const args of [['check'], ['selftest'], ['baseline', 'show'], ['exceptions', 'lint'], ['explain', 'src/app.ts'], ['ledger'], ['generate'], ['impact', '--files', 'src/app.ts']]) {
    const r = vendored(repo.root, args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, TAMPERED, args.join(' '));
    assert.equal(r.stdout.trim().split('\n').length, 1, args.join(' '));
  }
  const outside = bin(['check'], { cwd: repo.root });
  assert.equal(outside.code, 2, 'a lock makes the check mandatory, whichever copy runs');
  assert.match(outside.stdout, TAMPERED);
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  assert.equal(vendored(repo.root, ['check']).code, 0, 'vendoring again repairs the copy');
});

test('an added file, a link inside the copy and a corrupt lock count as tampering', () => {
  const { src } = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  writeFileSync(join(repo.root, TOOL, 'src', 'extra.mjs'), 'export {};\n');
  assert.match(vendored(repo.root, ['selftest']).stdout, TAMPERED);
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  symlinkSync(join(repo.root, TOOL, 'LICENSE'), join(repo.root, TOOL, 'src', 'link'));
  const linked = vendored(repo.root, ['selftest']);
  assert.equal(linked.code, 2);
  assert.match(linked.stdout, /^\[S2-VENDOR\] tools\/square2: the copy of the tool holds the symbolic link src\/link/);
  rmSync(join(repo.root, TOOL, 'src', 'link'));
  writeFileSync(join(repo.root, '.square2', 'lock.json'), '{not json');
  assert.match(vendored(repo.root, ['selftest']).stdout, /^\[S2-VENDOR\] \.square2\/lock\.json is unreadable or lacks version, commit and tree_sha256/);
});

test('the vendor marker: a lock that is gone, or a policy that names another path, is tampering', () => {
  const { src } = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  const policyPath = join(repo.root, '.square2', 'policy.json');
  const policy = readFileSync(policyPath, 'utf8');
  writeFileSync(policyPath, policy.replace('"vendored_path": "tools/square2"', '"vendored_path": "tools/elsewhere"'));
  const redirected = vendored(repo.root, ['selftest']);
  assert.equal(redirected.code, 2);
  assert.match(redirected.stdout, /^\[S2-VENDOR\] \.square2\/policy\.json names tools\/elsewhere, but this runner is tools\/square2/);
  writeFileSync(policyPath, policy);
  rmSync(join(repo.root, '.square2', 'lock.json'));
  const missing = vendored(repo.root, ['check']);
  assert.equal(missing.code, 2);
  assert.match(missing.stdout, /^\[S2-VENDOR\] this runner is a vendored copy but \.square2\/lock\.json is missing/);
  const declared = bin(['check'], { cwd: repo.root });
  assert.match(declared.stdout, /^\[S2-VENDOR\] \.square2\/policy\.json names the vendored path tools\/square2 but \.square2\/lock\.json is missing/);
});

test('verifyVendor: not vendored without a lock, a vendored path and the marker; the vendored path must be a normalised path', () => {
  const repo = simpleRepo();
  const dir = join(repo.root, '.square2');
  const tool = join(repo.root, '..');
  assert.deepEqual(verifyVendor({ root: repo.root, dir }, tool), { status: 'not-vendored' });
  writeFileSync(join(dir, 'lock.json'), JSON.stringify({ version: 'v', commit: 'c', tree_sha256: 'x' }));
  assert.match(/** @type {any} */ (verifyVendor({ root: repo.root, dir }, tool)).line, /lock\.json exists, but \.square2\/policy\.json names no vendored_path/);
  const policy = JSON.parse(readFileSync(join(dir, 'policy.json'), 'utf8'));
  for (const bad of ['../outside', '/abs/square2', 'tools/./square2', 'tools/square2/', '.git/x', '.square2/tool']) {
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ ...policy, vendored_path: bad }));
    const res = verifyVendor({ root: repo.root, dir }, tool);
    assert.equal(res.status, 'tampered', bad);
    assert.match(/** @type {any} */ (res).line, /is not a normalised repository path/, bad);
  }
});

test('vendor dereferences links of the source and refuses a dangling one; bad inputs exit 2', () => {
  const linked = toolSource({ extra: (src) => symlinkSync('../LICENSE', join(src, 'src', 'LICENSE-link')) });
  const repo = consumer();
  const r = bin(['vendor', '--from', linked.src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(readFileSync(join(repo.root, TOOL, 'src', 'LICENSE-link'), 'utf8'), readFileSync(join(linked.src, 'LICENSE'), 'utf8'));
  const dangling = toolSource({ extra: (src) => symlinkSync('../nowhere', join(src, 'src', 'dangling')) });
  const bad = bin(['vendor', '--from', dangling.src, '--ref', 'HEAD'], { cwd: repo.root });
  assert.equal(bad.code, 2, shown(bad));
  assert.match(bad.stdout, /^\[S2-VENDOR\] cannot copy src\/dangling: a dangling symbolic link/);
  const noTag = bin(['vendor', '--from', linked.src, '--ref', 'no-such-tag'], { cwd: repo.root });
  assert.equal(noTag.code, 2);
  assert.match(noTag.stdout, /^\[S2-VENDOR\] the source has no revision "no-such-tag"/);
  assert.equal(bin(['vendor', '--from', linked.src], { cwd: repo.root }).code, 2);
  const option = bin(['vendor', '--from', linked.src, '--ref', '-x'], { cwd: repo.root });
  assert.equal(option.code, 2);
  const unvendored = simpleRepo();
  const none = bin(['vendor', '--from', linked.src, '--ref', 'HEAD'], { cwd: unvendored.root });
  assert.equal(none.code, 2, shown(none));
  assert.match(none.stdout, /^\[S2-USAGE\] \.square2\/policy\.json names no vendored_path/);
  assert.equal(existsSync(join(unvendored.root, '.square2', 'lock.json')), false);
});

test('Candidate replaces the tool: judge from an edited vendored copy is S2-VENDOR against the lock of the base', () => {
  const { src } = toolSource();
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  repo.git(['add', '-A']);
  repo.commit('vendor');
  appendFileSync(join(repo.root, TOOL, 'src', 'base', 'clock.mjs'), '\n');
  const r = vendored(repo.root, ['judge', '--base', 'HEAD']);
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stderr, /^\[S2-VENDOR\] the running copy of the tool has the tree hash [0-9a-f]{64}, but \.square2\/lock\.json of the base names [0-9a-f]{64}/m);
  repo.git(['checkout', '--', TOOL]);
  const clean = vendored(repo.root, ['judge', '--base', 'HEAD']);
  assert.equal(clean.code, 0, shown(clean));
});

test('Edited vendored file: get, replay and judge of the vendored copy put the tamper line on standard error, with nothing on standard output', () => {
  const { src } = toolSource({ version: '0.2.0' });
  const repo = consumer();
  assert.equal(bin(['vendor', '--from', src, '--ref', 'HEAD'], { cwd: repo.root }).code, 0);
  repo.git(['add', '-A']);
  repo.commit('vendor');
  appendFileSync(join(repo.root, TOOL, 'src', 'base', 'clock.mjs'), '\n');
  for (const args of [['get', 'branch'], ['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', 'HEAD'], ['explain', 'src/app.ts', '--json']]) {
    const r = vendored(repo.root, args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.equal(r.stdout, '', args.join(' '));
    assert.match(r.stderr, TAMPERED, args.join(' '));
  }
  const judged = vendored(repo.root, ['judge', '--base', 'HEAD']);
  assert.equal(judged.code, 2, shown(judged));
  assert.equal(judged.stdout, '');
  assert.match(judged.stderr, /^\[S2-VENDOR\] the running copy of the tool has the tree hash /m);
});
