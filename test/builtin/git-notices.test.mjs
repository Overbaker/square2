import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { listFiles } from '../../src/base/git.mjs';
import { check as ledger, checkDefects, LEDGER_PATH } from '../../src/checks/builtin/ledger.mjs';
import { check as registries } from '../../src/checks/builtin/registries.mjs';
import { checkReserved } from '../../src/checks/builtin/reserved.mjs';
import { check as sync, writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { proofContext } from '../../src/model/proof.mjs';
import { tempDir } from '../support/model-fixture.mjs';
import { failingGit } from '../support/engine-git.mjs';
import { cleanup, contextFor, evidenceRepo, toolErrorOf } from '../support/evidence-fixture.mjs';
import { pipelineRepo, reservedEntry } from '../support/pipeline-repo.mjs';
import { checkContext } from '../support/repo-fixture.mjs';

after(cleanup);

const FAILED = 'fatal: simulated failure in .';

/**
 * Run `work` while git fails on the reading of the index.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withoutIndex(work) {
  const git = failingGit('diff-index');
  try {
    return await work();
  } finally {
    git.restore();
  }
}

test('ledger: a failed git is one line, and what git printed is a notice', async () => {
  const repo = evidenceRepo();
  repo.put(LEDGER_PATH, `${JSON.stringify({ id: 1, introducing: 'abcdef1', fix: 'abcdef2', class: 'tests', caught_by: [], correction: 'test', summary: 'defect 1' })}\n`);
  repo.commit('a defect');
  const ctx = await contextFor(repo, ['ARCH-LEDGER']);
  const err = await withoutIndex(() => toolErrorOf(() => ledger.check(ctx)));
  assert.equal(err.line, '[S2-TOOL] git failed while checking the ledger: it exited 128 — Instead: make sure git works in this repository and run again');
  assert.deepEqual(ctx.notices, [`git (checking the ledger): ${FAILED}`]);
});

test('ledger: checkDefects gives its notice too', async () => {
  const root = tempDir('square2-ledger-nogit-');
  /** @type {string[]} */
  const notices = [];
  const ctx = proofContext(root, { index: new Map(), anchors: [] });
  const err = await toolErrorOf(() => checkDefects(ctx, [{ id: 1, introducing: 'abcdef1', fix: 'abcdef2', class: 'tests', caught_by: [], correction: 'test', summary: 'defect 1', line: 1 }], [], (l) => notices.push(l)));
  assert.equal(err.code, 'S2-TOOL');
  assert.ok(notices.length > 0 && notices.every((l) => l.startsWith('git (checking the ledger): ')), notices.join('\n'));
  assert.ok(notices.some((l) => /^git \(checking the ledger\): fatal: not a git repository/.test(l)), notices.join('\n'));
});

test('reserved: a failed git is one line with a notice; a base that git cannot read gives a notice too', async () => {
  const repo = pipelineRepo({ reserved: [reservedEntry()] });
  /** @type {string[]} */
  const notices = [];
  const notice = (/** @type {string} */ l) => { notices.push(l); };
  const err = await withoutIndex(() => toolErrorOf(() => checkReserved(repo.root, [/** @type {any} */ (reservedEntry({ append_only: false }))], null, notice)));
  assert.equal(err.line, '[S2-TOOL] git failed while checking reserved files: it exited 128 — Instead: make sure git works in this repository and run again');
  assert.deepEqual(notices, [`git (checking reserved files): ${FAILED}`]);
  notices.length = 0;
  const base = 'f'.repeat(40);
  const history = await toolErrorOf(() => checkReserved(repo.root, [/** @type {any} */ (reservedEntry())], base, notice));
  assert.equal(history.line, `[S2-HISTORY] cannot read migrations at the base commit ${base}: git exited 128 — Instead: fetch the base commit or name one`);
  assert.equal(notices.length, 1, notices.join('\n'));
  assert.match(notices[0] ?? '', /^git \(reading migrations at the base commit\): fatal: /);
});

test('sync: a failed git is one line with a notice, in check and in generate', async () => {
  const repo = evidenceRepo((m) => {
    m.policy.enforcement_file = 'AGENTS.md';
    m.files['AGENTS.md'] = '# Agents\n\n<!-- square2:begin enforcement -->\n<!-- square2:end enforcement -->\n';
  });
  const ctx = await contextFor(repo, ['ARCH-SYNC']);
  const err = await withoutIndex(() => toolErrorOf(() => sync.check(ctx)));
  assert.equal(err.line, '[S2-TOOL] git failed while checking the enforcement block: it exited 128 — Instead: make sure git works in this repository and run again');
  assert.deepEqual(ctx.notices, [`git (checking the enforcement block): ${FAILED}`]);
  /** @type {string[]} */
  const notices = [];
  const files = await listFiles(repo.root);
  await withoutIndex(() => toolErrorOf(() => writeEnforcementBlock({ root: repo.root, model: ctx.model, files, notice: (l) => { notices.push(l); } })));
  assert.deepEqual(notices, [`git (checking the enforcement block): ${FAILED}`]);
});

test('registries: a failed git is one line with a notice', async () => {
  const repo = pipelineRepo();
  const ctx = await checkContext(repo, { ids: ['ARCH-REGISTRY'] });
  const err = await withoutIndex(() => toolErrorOf(() => registries.check(ctx)));
  assert.equal(err.line, '[S2-TOOL] git failed while the registries were read: it exited 128 — Instead: make git work in this repository (git status must succeed), then run again');
  assert.deepEqual(ctx.notices, [`git (the registries were read): ${FAILED}`]);
});
