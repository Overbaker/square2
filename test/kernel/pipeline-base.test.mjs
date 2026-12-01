import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { HEAD_BASE_NOTICE } from '../../src/kernel/run.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { builtinRecord, cleanup, pipeline, pipelineRepo, reservedEntry } from '../support/pipeline-repo.mjs';

after(cleanup);

/**
 * A committed repository whose only guardrail is ARCH-RESERVED with one append-only entry, and
 * the first migration.
 * @param {string} [branch] policy.branch
 */
function reservedRepo(branch = 'main') {
  const repo = pipelineRepo({
    guardrails: [builtinRecord('ARCH-RESERVED')],
    registries: [],
    reserved: [reservedEntry()],
    files: { 'migrations/001-init.sql': 'create table a;\n' },
    edit: (m) => { m.policy.branch = branch; },
  });
  return { ...repo, head: () => repo.git(['rev-parse', 'HEAD']) };
}

/**
 * @param {Awaited<ReturnType<typeof pipeline>>} r
 * @returns {string[]} the reserved findings
 */
function reserved(r) {
  return r.stdout.filter((l) => l.startsWith('[ARCH-RESERVED]'));
}

test('two branches that went apart: the base is their merge base, so a file of the other branch is never taken for a removed file', async () => {
  const repo = reservedRepo();
  const fork = repo.head();
  repo.put('migrations/003-other.sql', 'create table c;\n');
  repo.commit('integrated');
  repo.git(['update-ref', 'refs/remotes/origin/main', repo.head()]);
  repo.git(['checkout', '-q', '--detach', fork]);
  repo.put('migrations/002-topic.sql', 'create table b;\n');
  repo.commit('topic');
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 0, shown(r));
  assert.equal(r.report.base_sha, fork);
  assert.ok(!r.stderr.includes(HEAD_BASE_NOTICE));
  const named = await pipeline(repo.root, { base: 'origin/main' });
  assert.equal(named.exitCode, 0, shown(named));
  assert.equal(named.report.base_sha, fork, 'a named base is replaced by its merge base with HEAD');
  repo.put('migrations/001-init.sql', 'changed\n');
  const changed = await pipeline(repo.root);
  assert.equal(changed.exitCode, 1);
  assert.deepEqual(reserved(changed).map((l) => l.split(' — ')[0]), ['[ARCH-RESERVED] migrations/001-init.sql reserved/migration: file present at the base was changed or removed']);
});

test('a base equal to HEAD gives one notice; a named base equal to HEAD gives none', async () => {
  const repo = reservedRepo();
  repo.git(['update-ref', 'refs/remotes/origin/main', repo.head()]);
  repo.put('migrations/002-next.sql', 'create table b;\n');
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 0, shown(r));
  assert.equal(r.report.base_sha, repo.head());
  assert.equal(r.stderr.filter((l) => l === HEAD_BASE_NOTICE).length, 1, shown(r));
  const named = await pipeline(repo.root, { base: 'HEAD' });
  assert.equal(named.report.base_sha, repo.head());
  assert.ok(!named.stderr.includes(HEAD_BASE_NOTICE));
});

test('without the branch of the policy on the remote, the base comes from the default branch of the remote', async () => {
  const repo = reservedRepo('trunk');
  const first = repo.head();
  repo.put('migrations/002-next.sql', 'create table b;\n');
  repo.commit('next');
  const none = await pipeline(repo.root);
  assert.equal(none.exitCode, 2, shown(none));
  repo.git(['update-ref', 'refs/remotes/origin/HEAD', first]);
  const r = await pipeline(repo.root);
  assert.equal(r.exitCode, 0, shown(r));
  assert.equal(r.report.base_sha, first);
  repo.put('migrations/000-early.sql', 'create table z;\n');
  const low = await pipeline(repo.root);
  assert.equal(low.exitCode, 1);
  assert.deepEqual(reserved(low).map((l) => l.split(' — ')[0]), ['[ARCH-RESERVED] migrations/000-early.sql reserved/migration: new prefix 0 must exceed base prefix 1 in migrations/001-init.sql']);
});

test('a base that cannot be found is exit 2 with S2-HISTORY when an entry is append_only', async () => {
  const repo = reservedRepo();
  const missing = await pipeline(repo.root);
  assert.equal(missing.exitCode, 2, shown(missing));
  assert.deepEqual(missing.stdout, ['[S2-HISTORY] reserved entry migration is append_only, and the base commit cannot be resolved — Instead: fetch the base commit or name one']);
  assert.equal(missing.report.base_sha, null);
  const absent = await pipeline(repo.root, { base: 'absent' });
  assert.equal(absent.exitCode, 2);
  assert.deepEqual(absent.stdout, ['[S2-HISTORY] the base "absent" does not name a commit of this repository — Instead: fetch the base commit with its history (git fetch --unshallow) or name one with --base <ref>']);
  const other = pipelineRepo({ guardrails: [builtinRecord('ARCH-RESERVED')], registries: [], reserved: [reservedEntry({ append_only: false })], files: { 'migrations/001-init.sql': 'x\n' } });
  const free = await pipeline(other.root);
  assert.equal(free.exitCode, 0, shown(free));
});

test('the base is resolved only when ARCH-RESERVED is planned', async () => {
  const repo = reservedRepo();
  repo.git(['update-ref', 'refs/remotes/origin/main', repo.head()]);
  const r = await pipeline(repo.root, { base: 'absent', only: ['ARCH-RESERVED'] });
  assert.equal(r.exitCode, 2);
  const plain = pipelineRepo();
  const ok = await pipeline(plain.root, { base: 'absent' });
  assert.equal(ok.exitCode, 0, shown(ok));
  assert.equal(ok.report.base_sha, null);
});
