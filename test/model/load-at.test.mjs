import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { loadModel, loadModelAt } from '../../src/model/load.mjs';
import { ENGINE_ID, TODAY, cleanup, createRepo, engineGuardrail, git, tempDir, withArchitecture } from '../support/model-fixture.mjs';

after(cleanup);

test('a commit without a model gives present: false', async () => {
  const repo = createRepo();
  const withModel = repo.git(['rev-parse', 'HEAD']);
  repo.remove('.square2/policy.json');
  const without = repo.commit('drop the policy');
  assert.deepEqual(await loadModelAt(repo.root, without, { today: TODAY }), { present: false, model: null });
  const earlier = await loadModelAt(repo.root, withModel, { today: TODAY });
  assert.equal(earlier.present, true);
  assert.deepEqual(earlier.model?.diagnostics, []);
});

test('a commit with a model gives the same model as loadModel on a clean checkout of it', async () => {
  const repo = createRepo((m) => {
    withArchitecture(m);
    m.generated = [{ ...engineGuardrail(), id: 'S2-GEN-ONE', proof: null, state: 'proposed' }];
  });
  const commit = repo.git(['rev-parse', 'HEAD']);
  const at = await loadModelAt(repo.root, commit, { today: TODAY });
  const clone = join(tempDir(), 'clone');
  git(tempDir(), ['clone', '-q', repo.root, clone]);
  const disk = await loadModel(clone, { today: TODAY });
  assert.deepEqual(disk.diagnostics, []);
  assert.equal(at.present, true);
  const model = /** @type {import('../../src/model/load.mjs').Model} */ (at.model);
  assert.deepEqual(model.diagnostics, []);
  assert.deepEqual(model.guardrails, disk.guardrails);
  assert.deepEqual(model.policy, disk.policy);
  assert.deepEqual(model.architecture, disk.architecture);
  assert.equal(model.digest, disk.digest);
  const tree = await loadModelAt(repo.root, repo.git(['rev-parse', 'HEAD^{tree}']), { today: TODAY });
  assert.equal(tree.model?.digest, disk.digest);
});

test('a file changed only in the work tree is not seen', async () => {
  const repo = createRepo();
  writeFileSync(join(repo.root, '.square2/policy.json'), '// broken\n');
  writeFileSync(join(repo.root, '.square2/guardrails.generated.json'), '{}\n');
  repo.put('.square2/review.json', '{ "schema_version": 2, "nope": 1 }\n');
  const disk = await loadModel(repo.root, { today: TODAY });
  assert.ok(disk.diagnostics.some((d) => d.includes('.square2/policy.json cannot be read as JSON')), disk.diagnostics.join('\n'));
  const at = await loadModelAt(repo.root, 'HEAD', { today: TODAY });
  assert.deepEqual(at.model?.diagnostics, []);
  assert.equal(at.model?.review, null);
  rmSync(join(repo.root, '.square2'), { recursive: true });
  assert.deepEqual((await loadModelAt(repo.root, 'HEAD', { today: TODAY })).model?.diagnostics, []);
});

test('at a commit the schema, the record rules and the evidence are checked; the proofs and fixtures are not', async () => {
  const repo = createRepo((m) => {
    const g = /** @type {Record<string, any>} */ (m.guardrails.find((x) => x.id === ENGINE_ID));
    g.proof = { kind: 'decision', anchor: 'docs/decisions.md#missing' };
    delete m.files[`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`];
    m.exceptions = { schema_version: 2, exceptions: [{ id: 'E-1', guardrail: 'S2-NOPE-X', scope: 'src/a.ts', reason: 'r', owner: 'o', adr: 'a', created_at: '2026-11-01', expires_at: '2026-11-20' }] };
    m.generated = [{ ...engineGuardrail(), id: 'ARCH-MINE' }];
  });
  const at = await loadModelAt(repo.root, 'HEAD', { today: TODAY });
  const lines = at.model?.diagnostics ?? [];
  assert.ok(lines.some((d) => d.includes('exception E-1 names the unknown guardrail S2-NOPE-X')), lines.join('\n'));
  assert.ok(lines.some((d) => d.includes('guardrail ARCH-MINE uses the prefix ARCH-')), lines.join('\n'));
  assert.equal(lines.some((d) => d.includes('#missing') || d.includes('fixture')), false, lines.join('\n'));
  const disk = await loadModel(repo.root, { today: TODAY });
  assert.ok(disk.diagnostics.some((d) => d.includes('#missing')));
  assert.ok(disk.diagnostics.some((d) => d.includes('fixture directory')));
});

test('a revision that names nothing is [S2-HISTORY]', async () => {
  const repo = createRepo();
  for (const rev of ['no-such-branch', 'f'.repeat(40), '--output=x']) {
    await assert.rejects(loadModelAt(repo.root, rev), (err) => err instanceof ToolError && err.code === 'S2-HISTORY', rev);
  }
});
