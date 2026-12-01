import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { listIndex } from '../../src/base/git.mjs';
import { proofContext, proofProblem, reportProblem } from '../../src/model/proof.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { ANCHORS, ENGINE_ID, TODAY, cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';

after(cleanup);

const REPLAY = `.square2/replay/${ENGINE_ID}.json`;

/** @param {string} root */
const load = (root) => loadModel(root, { today: TODAY });

/**
 * A repository whose HEAD is c3: c1 (the model), c2 (adds a violation), c3 (fixes it). The engine
 * guardrail has a failure proof on c2 with a staged replay report.
 * @param {(report: Record<string, any>, shas: { c1: string, c2: string, c3: string }) => unknown} [edit]
 * @param {(proof: Record<string, any>, shas: { c1: string, c2: string, c3: string }) => Record<string, any>} [editProof]
 */
function failureRepo(edit = (r) => r, editProof = (p) => p) {
  const repo = createRepo();
  const c1 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/bad.ts', "import x from 'vendor';\n");
  const c2 = repo.commit('violation');
  repo.remove('src/bad.ts');
  const c3 = repo.commit('fix');
  const shas = { c1, c2, c3 };
  const report = { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: c2, fires: true }, parent: { sha: c1, fires: false } };
  const edited = edit(report, shas);
  repo.put(REPLAY, typeof edited === 'string' ? edited : `${JSON.stringify(edited, null, 2)}\n`);
  const proof = editProof({ kind: 'failure', commit: c2.slice(0, 12), replay: REPLAY }, shas);
  repo.write('guardrails', { schema_version: 2, guardrails: repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, proof } : g)) });
  return { repo, shas };
}

test('a failure proof with a tracked report that fires on the commit and not on its parent is valid', async () => {
  const { repo } = failureRepo();
  assert.deepEqual((await load(repo.root)).diagnostics, []);
});

test('each wrong replay report is [S2-MODEL] naming the guardrail and the report', async () => {
  /** @type {Array<[(r: any, s: any) => unknown, string]>} */
  const variants = [
    [(r) => ({ ...r, guardrail: 'S2-OTHER-X' }), `is no replay report of ${ENGINE_ID}`],
    [(r) => ({ ...r, schema_version: 1 }), `is no replay report of ${ENGINE_ID}`],
    [(r, s) => ({ ...r, commit: { sha: s.c1, fires: true } }), 'replays another commit than'],
    [(r) => ({ ...r, commit: { ...r.commit, fires: false } }), `shows ${ENGINE_ID} silent on`],
    [(r) => ({ ...r, parent: { ...r.parent, fires: true } }), `does not show ${ENGINE_ID} silent on the parent`],
    [(r) => ({ ...r, parent: null }), `does not show ${ENGINE_ID} silent on the parent`],
    [(r, s) => ({ ...r, parent: { sha: s.c3, fires: false } }), 'names another parent than'],
    [(r) => ({ ...r, parent: { sha: null, fires: false } }), 'names another parent than'],
    [() => '{not json', 'is no JSON replay report'],
  ];
  for (const [edit, expected] of variants) {
    const { repo } = failureRepo(edit);
    const { diagnostics } = await load(repo.root);
    assert.ok(diagnostics.some((d) => d.startsWith('[S2-MODEL] .square2/guardrails.json ') && d.includes(ENGINE_ID) && d.includes(REPLAY) && d.includes(expected)), `${expected}:\n${diagnostics.join('\n')}`);
  }
});

test('a proof commit that is unknown or outside the history of HEAD is [S2-MODEL]', async () => {
  const unknown = failureRepo(undefined, (p) => ({ ...p, commit: 'deadbeefdeadbeef' }));
  const lines = (await load(unknown.repo.root)).diagnostics;
  assert.ok(lines.some((d) => d.includes(ENGINE_ID) && d.includes('commit deadbeefdeadbeef does not resolve in the history of HEAD')), lines.join('\n'));

  const { repo, shas } = failureRepo();
  repo.commit('proof');
  repo.git(['checkout', '-q', '-b', 'side', shas.c1]);
  repo.put('side.txt', 'x\n');
  const side = repo.commit('side');
  repo.git(['checkout', '-q', 'main']);
  const guardrails = JSON.parse(repo.git(['show', ':.square2/guardrails.json']));
  guardrails.guardrails = guardrails.guardrails.map((/** @type {any} */ g) => (g.id === ENGINE_ID ? { ...g, proof: { ...g.proof, commit: side } } : g));
  repo.write('guardrails', guardrails);
  const off = (await load(repo.root)).diagnostics;
  assert.ok(off.some((d) => d.includes(`commit ${side} does not resolve in the history of HEAD`)), off.join('\n'));
});

test('the replay report must be tracked, a regular file and inside the repository', async () => {
  const { repo } = failureRepo();
  repo.git(['rm', '-q', '--cached', '--', REPLAY]);
  let lines = (await load(repo.root)).diagnostics;
  assert.ok(lines.some((d) => d.includes(`replay names ${REPLAY}, which is not tracked`)), lines.join('\n'));
  repo.git(['add', '-N', '--', REPLAY]);
  lines = (await load(repo.root)).diagnostics;
  assert.ok(lines.some((d) => d.includes(`replay names ${REPLAY}, which is not tracked`)), `intent-to-add is not tracked:\n${lines.join('\n')}`);
  repo.git(['rm', '-q', '--cached', '-f', '--', REPLAY]);
  rmSync(join(repo.root, REPLAY));
  const outside = join(tempDir(), 'report.json');
  writeFileSync(outside, '{}\n');
  symlinkSync(outside, join(repo.root, REPLAY));
  repo.git(['add', '--', REPLAY]);
  lines = (await load(repo.root)).diagnostics;
  assert.ok(lines.some((d) => d.includes('not as a regular file')), lines.join('\n'));
});

test('a root commit is replayed with "parent": { "sha": null }; naming any parent is rejected', async () => {
  const repo = createRepo();
  const root = repo.git(['rev-parse', 'HEAD']);
  repo.put('docs/next.md', 'x\n');
  const next = repo.commit('next');
  const write = (/** @type {unknown} */ parent) => {
    repo.put(REPLAY, `${JSON.stringify({ schema_version: 2, guardrail: ENGINE_ID, commit: { sha: root, fires: true }, parent: { sha: parent, fires: false } }, null, 2)}\n`);
    repo.write('guardrails', { schema_version: 2, guardrails: repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, proof: { kind: 'failure', commit: root, replay: REPLAY } } : g)) });
  };
  write(null);
  assert.deepEqual((await load(repo.root)).diagnostics, []);
  write(next);
  const lines = (await load(repo.root)).diagnostics;
  assert.ok(lines.some((d) => d.includes('is a root commit (expected "sha": null)')), lines.join('\n'));
});

test('a shallow clone is [S2-HISTORY] when a failure proof needs the history', async () => {
  const { repo } = failureRepo();
  repo.commit('proof');
  const clone = join(tempDir(), 'clone');
  const r = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${repo.root}`, clone], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  await assert.rejects(load(clone), (err) => err instanceof ToolError && err.code === 'S2-HISTORY' && err.line.startsWith('[S2-HISTORY] '));
});

test('a shallow clone with decision proofs only is judged', async () => {
  const repo = createRepo();
  repo.put('docs/next.md', 'x\n');
  repo.commit('next');
  const clone = join(tempDir(), 'clone');
  const r = spawnSync('git', ['clone', '-q', '--depth', '1', `file://${repo.root}`, clone], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual((await load(clone)).diagnostics, []);
});

test('decision proofs: the file is tracked, matches policy.anchors and holds the marker line; a heading is no anchor', async () => {
  const cases = [
    [`${ANCHORS}#decisions`, 'has no line <a id="decisions"></a>'],
    [`${ANCHORS}#missing`, 'has no line <a id="missing"></a>'],
    ['docs/draft.md#no-vendor', 'which matches no glob of policy.anchors'],
    ['docs/untracked.md#no-vendor', 'which is not tracked'],
  ];
  for (const [anchor, expected] of cases) {
    const repo = createRepo((m) => {
      /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).proof = { kind: 'decision', anchor };
      m.files['docs/draft.md'] = '<a id="no-vendor"></a>\n';
    });
    writeFileSync(join(repo.root, 'docs/untracked.md'), '<a id="no-vendor"></a>\n');
    const lines = (await load(repo.root)).diagnostics;
    assert.ok(lines.some((d) => d.includes(ENGINE_ID) && d.includes(anchor) && d.includes(expected)), `${anchor}:\n${lines.join('\n')}`);
  }
});

test('an anchor file may hold spaces in its name', async () => {
  const spaced = 'docs/Decision Record.md';
  const repo = createRepo((m) => {
    m.policy.anchors = [ANCHORS, spaced];
    m.files[spaced] = '<a id="no-vendor"></a>\n';
    /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).proof = { kind: 'decision', anchor: `${spaced}#no-vendor` };
  });
  assert.deepEqual((await load(repo.root)).diagnostics, []);
  repo.put(spaced, 'no marker\n');
  const lines = (await load(repo.root)).diagnostics;
  assert.ok(lines.some((d) => d.includes(`names #no-vendor, but ${spaced} has no line`)), lines.join('\n'));
});

test('reportProblem awaits the lookup: an unknown commit is never accepted', async () => {
  const { repo, shas } = failureRepo();
  const ctx = proofContext(repo.root, { index: await listIndex(repo.root), anchors: [ANCHORS] });
  assert.equal(await ctx.resolveCommit('deadbeefdeadbeef'), undefined);
  assert.equal(await ctx.resolveCommit(shas.c2.slice(0, 7)), shas.c2);
  const good = { schema_version: 2, guardrail: ENGINE_ID, commit: { sha: shas.c2, fires: true }, parent: { sha: shas.c1, fires: false } };
  assert.equal(await reportProblem(ctx.resolveCommit, good, ENGINE_ID, shas.c2, shas.c1), null);
  const unknown = { ...good, commit: { sha: 'deadbeefdeadbeef', fires: true } };
  assert.match(String(await reportProblem(ctx.resolveCommit, unknown, ENGINE_ID, shas.c2, shas.c1)), /replays another commit/);
  const g = /** @type {any} */ ({ id: ENGINE_ID, state: 'enforce', proof: { kind: 'failure', commit: 'deadbeefdeadbeef', replay: REPLAY } });
  assert.match(String(await proofProblem(ctx, g)), /does not resolve in the history of HEAD/);
});

test('no setting turns the proof rule off', async () => {
  const repo = createRepo((m) => { /** @type {Record<string, any>} */ (m.guardrails.find((g) => g.id === ENGINE_ID)).proof = null; });
  const env = { ...process.env };
  try {
    process.env.SQUARE2_REQUIRE_PROVENANCE = 'false';
    const lines = (await loadModel(repo.root, /** @type {any} */ ({ today: TODAY, provenance: false, requireProof: false }))).diagnostics;
    assert.ok(lines.some((d) => d.includes(`guardrail ${ENGINE_ID} is in enforce without a proof`)), lines.join('\n'));
  } finally {
    process.env = env;
  }
  repo.write('policy', { ...repo.model.policy, require_provenance: false });
  const lines = (await load(repo.root)).diagnostics;
  assert.ok(lines.some((d) => d.includes('/require_provenance is not an allowed property')), lines.join('\n'));
});

test('a replay report that is null, a list or a text, or that has no commit, is [S2-MODEL] naming the guardrail and the report', async () => {
  /** @type {Array<[(r: any) => unknown, string]>} */
  const variants = [
    [() => 'null\n', `is no replay report of ${ENGINE_ID}`],
    [() => '[]\n', `is no replay report of ${ENGINE_ID}`],
    [() => '"x"\n', `is no replay report of ${ENGINE_ID}`],
    [(r) => ({ ...r, commit: null }), 'replays another commit than'],
  ];
  for (const [edit, expected] of variants) {
    const { repo } = failureRepo(edit);
    const { diagnostics } = await load(repo.root);
    assert.ok(diagnostics.some((d) => d.startsWith('[S2-MODEL] .square2/guardrails.json ') && d.includes(ENGINE_ID) && d.includes(REPLAY) && d.includes(expected)), `${expected}:\n${diagnostics.join('\n')}`);
  }
});

test('the replay report that the proof names is read, also below another path of .square2/replay', async () => {
  const OTHER = `.square2/replay/2026/${ENGINE_ID}-first.json`;
  const moved = failureRepo((r) => r, (p) => ({ ...p, replay: OTHER }));
  const good = moved.repo.git(['show', `:${REPLAY}`]);
  moved.repo.put(OTHER, `${good}\n`);
  moved.repo.git(['rm', '-q', '-f', '--', REPLAY]);
  assert.deepEqual((await load(moved.repo.root)).diagnostics, []);

  const named = failureRepo((r) => r, (p) => ({ ...p, replay: OTHER }));
  named.repo.put(OTHER, `${JSON.stringify({ ...JSON.parse(named.repo.git(['show', `:${REPLAY}`])), guardrail: 'S2-OTHER-X' }, null, 2)}\n`);
  const { diagnostics } = await load(named.repo.root);
  assert.ok(diagnostics.some((d) => d.startsWith('[S2-MODEL] .square2/guardrails.json ') && d.includes(ENGINE_ID) && d.includes(OTHER) && d.includes(`is no replay report of ${ENGINE_ID}`)), diagnostics.join('\n'));
});
