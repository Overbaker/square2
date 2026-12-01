import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { VERSION } from '../../src/base/version.mjs';
import { VIOLATION, bin, cli, reportErrors, shown, simpleRepo, snapshot } from '../support/cli-fixture.mjs';
import { approval, approvalsDoc, writeGuardrails } from '../support/judge-fixture.mjs';
import { cleanup, engineGuardrail, externalGuardrail, git, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

/**
 * @param {string} path
 * @returns {Record<string, any>}
 */
function reportAt(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** A repository with the simple model at `base`, a branch `topic` and the guardrail S2-NO-VENDOR demoted on it. */
function demotedRepo() {
  const repo = simpleRepo();
  const base = repo.git(['rev-parse', 'HEAD']);
  repo.git(['checkout', '-q', '-b', 'topic']);
  writeGuardrails(repo, [{ ...engineGuardrail(), state: 'observe' }, externalGuardrail()]);
  const head = repo.commit('demote');
  return { repo, base, head };
}

test('First adoption: judge --base exits 0 with S2-ADOPTION, and its report says adoption and matches the schema', async () => {
  const repo = simpleRepo();
  git(repo.root, ['checkout', '-q', '--orphan', 'empty']);
  git(repo.root, ['rm', '-q', '-r', '--cached', '.']);
  writeFileSync(join(repo.root, 'README.md'), 'start\n');
  git(repo.root, ['add', 'README.md']);
  git(repo.root, ['commit', '-q', '-m', 'start']);
  const base = git(repo.root, ['rev-parse', 'HEAD']);
  git(repo.root, ['checkout', '-q', '-f', 'main']);
  git(repo.root, ['merge', '-q', '--allow-unrelated-histories', '-m', 'adopt', 'empty']);
  const out = tempDir('square2-cli-judge-');
  const path = join(out, 'judge.json');
  const r = await cli(['judge', '--base', base, '--report', path], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.match(r.stdout, /^\[S2-ADOPTION\] the base [0-9a-f]{12} has no \.square2\/policy\.json, so there is nothing to weaken — Instead: /);
  const doc = reportAt(path);
  assert.deepEqual(reportErrors(doc), []);
  assert.equal(doc.command, 'judge');
  assert.equal(doc.policy.adoption, true);
  assert.equal(doc.base_sha, base);
  assert.equal(doc.exit_code, 0);
  assert.deepEqual(doc.tool, { version: VERSION });
  assert.deepEqual(readdirSync(out), ['judge.json'], 'written whole, with no temporary file left');
  assert.ok(!readFileSync(path, 'utf8').includes(repo.root));
});

test('a change without an approval: exit 1, one S2-POLICY line for each change and the digest; the report holds the changes', async () => {
  const { repo, base, head } = demotedRepo();
  const path = join(tempDir('square2-cli-judge-'), 'judge.json');
  const r = await cli(['judge', '--base', 'main', '--report', path], { cwd: repo.root });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /^\[S2-POLICY\] guardrails\.S2-NO-VENDOR\.state — Instead: keep the constraint, or get an approval at the base$/m);
  const digest = /^policy_digest: ([0-9a-f]{64})$/m.exec(r.stdout)?.[1];
  assert.ok(digest, r.stdout);
  assert.match(r.stderr, /need an approval at the base/);
  const doc = reportAt(path);
  assert.deepEqual(reportErrors(doc), []);
  assert.deepEqual([doc.base_sha, doc.head_sha, doc.exit_code, doc.policy.digest, doc.policy.approval], [base, head, 1, digest, null]);
  assert.deepEqual(doc.policy.changes.map((/** @type {any[]} */ c) => c[0]), ['guardrails.S2-NO-VENDOR.state']);
  assert.equal(doc.plan.mode, 'all');
  assert.deepEqual(doc.findings, []);
});

test('Approved: an approval of the base with the printed digest admits the change, exit 0, and names the approval', async () => {
  const { repo } = demotedRepo();
  const first = await cli(['judge', '--base', 'main'], { cwd: repo.root });
  const digest = /** @type {string} */ (/^policy_digest: ([0-9a-f]{64})$/m.exec(first.stdout)?.[1]);
  repo.git(['checkout', '-q', 'main']);
  repo.write('approvals', approvalsDoc([approval(digest)]));
  repo.commit('approve');
  repo.git(['checkout', '-q', 'topic']);
  const r = await cli(['judge', '--base', 'main'], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.match(r.stdout, /^policy_approval: A-1 by approver-one$/m);
});

test('--head names the candidate; without it HEAD is judged; the work tree is not read', async () => {
  const { repo, head } = demotedRepo();
  repo.git(['checkout', '-q', 'main']);
  const atMain = await cli(['judge', '--base', 'main'], { cwd: repo.root });
  assert.equal(atMain.code, 0, shown(atMain));
  assert.match(atMain.stderr, /no change needs an approval/);
  const viaHead = await cli(['judge', '--base', 'main', '--head', head], { cwd: repo.root });
  assert.equal(viaHead.code, 1, shown(viaHead));
  writeFileSync(join(repo.root, '.square2', 'policy.json'), '{ not json');
  const dirty = await cli(['judge', '--base', 'main'], { cwd: repo.root });
  assert.equal(dirty.code, 0, `an edit of the work tree does not count: ${shown(dirty)}`);
});

test('Base not fetched: a base that does not resolve is S2-HISTORY, exit 2, and the report says so', async () => {
  const repo = simpleRepo();
  const path = join(tempDir('square2-cli-judge-'), 'judge.json');
  const r = await cli(['judge', '--base', 'f'.repeat(40), '--report', path], { cwd: repo.root });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stderr, /^\[S2-HISTORY\] the base revision "f{40}" does not name a commit of this clone — Instead: /m);
  const doc = reportAt(path);
  assert.deepEqual(reportErrors(doc), []);
  assert.equal(doc.exit_code, 2);
  assert.equal(doc.policy, null);
  assert.match(doc.diagnostics[0], /^\[S2-HISTORY\] /);
  const head = await cli(['judge', '--base', 'HEAD', '--head', 'no-such-branch'], { cwd: repo.root });
  assert.equal(head.code, 2);
  assert.match(head.stderr, /^\[S2-HISTORY\] the head revision "no-such-branch"/m);
});

test('Baseline grew in the branch: check exits 0 for the finding, and judge reports the new entry', async () => {
  const repo = simpleRepo((m) => { m.approvals = { schema_version: 2, approvals: [{ id: 'A-0001', approver: 'approver-one', date: '2026-11-30', reason: 'intro', adr: 'ADR-1' }] }; });
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('src/b.ts', VIOLATION);
  assert.equal((await cli(['check'], { cwd: repo.root })).code, 1);
  const grown = await cli(['baseline', 'grow', '--approval', 'A-0001'], { cwd: repo.root });
  assert.equal(grown.code, 0, shown(grown));
  repo.git(['add', '-A']);
  repo.commit('grow the baseline');
  const check = await cli(['check'], { cwd: repo.root });
  assert.equal(check.code, 0, shown(check));
  const r = await cli(['judge', '--base', 'main'], { cwd: repo.root });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /^\[S2-POLICY\] baseline\.[0-9a-f]{64} — Instead: /m);
});

test('judge writes nothing into the tree, also through the real binary', () => {
  const { repo } = demotedRepo();
  const before = snapshot(repo.root);
  const r = bin(['judge', '--base', 'main'], { cwd: repo.root });
  assert.equal(r.code, 1, shown(r));
  assert.deepEqual(snapshot(repo.root), before);
  assert.equal(existsSync(join(repo.root, 'judge.json')), false);
});

test('judge with --root through a link gives the exit code and the lines of the real path, and names neither path', async () => {
  const { repo } = demotedRepo();
  const outside = tempDir('square2-cli-judge-root-');
  const link = join(outside, 'link');
  symlinkSync(repo.root, link);
  const paths = [repo.root, realpathSync(repo.root), link];
  /** @param {string} root */
  const judgeAt = (root) => cli(['--root', root, 'judge', '--base', 'main'], { cwd: outside });

  const realOne = await judgeAt(repo.root);
  const viaLink = await judgeAt(link);
  assert.equal(realOne.code, 1, shown(realOne));
  assert.deepEqual([viaLink.code, viaLink.stdout, viaLink.stderr], [realOne.code, realOne.stdout, realOne.stderr]);
  assert.match(viaLink.stdout, /^\[S2-POLICY\] guardrails\.S2-NO-VENDOR\.state /m);
  for (const p of paths) assert.ok(!viaLink.stdout.includes(p) && !viaLink.stderr.includes(p), p);

  const digest = /** @type {string} */ (/^policy_digest: ([0-9a-f]{64})$/m.exec(viaLink.stdout)?.[1]);
  repo.git(['checkout', '-q', 'main']);
  repo.write('approvals', approvalsDoc([approval(digest)]));
  repo.commit('approve');
  repo.git(['checkout', '-q', 'topic']);
  const approvedReal = await judgeAt(repo.root);
  const approvedLink = await judgeAt(link);
  assert.equal(approvedReal.code, 0, shown(approvedReal));
  assert.deepEqual([approvedLink.code, approvedLink.stdout, approvedLink.stderr], [approvedReal.code, approvedReal.stdout, approvedReal.stderr]);
  assert.match(approvedLink.stdout, /^policy_approval: A-1 by approver-one$/m);
  for (const p of paths) assert.ok(!approvedLink.stdout.includes(p) && !approvedLink.stderr.includes(p), p);
});
