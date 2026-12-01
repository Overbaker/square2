import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { statusSnapshot } from '../../src/base/git.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { registryCase, registryRepo, treeCase, treeRepo } from '../support/pipeline-property.mjs';
import { cleanup, pipeline } from '../support/pipeline-repo.mjs';

after(cleanup);

test('P1: the lines and the report bytes do not depend on the order of files and guardrails, on concurrency, or on the run', async () => {
  await fc.assert(
    fc.asyncProperty(treeCase, fc.integer({ min: 1, max: 16 }), fc.integer({ min: 1, max: 16 }), async (c, one, two) => {
      const first = await pipeline(treeRepo(c, { reorder: false }).root, { concurrency: one });
      assert.notEqual(first.exitCode, 2, shown(first));
      const other = treeRepo(c, { reorder: true }).root;
      for (const concurrency of [two, one]) {
        const r = await pipeline(other, { concurrency });
        assert.equal(r.exitCode, first.exitCode);
        assert.deepEqual(r.stdout, first.stdout);
        assert.deepEqual(r.stderr, first.stderr);
        assert.equal(r.text, first.text);
      }
      cleanup();
    }),
    { numRuns: 12 },
  );
});

test('P2: generators that write only into their output directory leave the tree as it was; one that changes a tracked path is S2-WROTE naming it', async () => {
  await fc.assert(
    fc.asyncProperty(registryCase, async (c) => {
      const clean = registryRepo(c, { writes: false }).repo;
      const before = await statusSnapshot(clean.root);
      const ok = await pipeline(clean.root);
      assert.deepEqual(await statusSnapshot(clean.root), before);
      assert.notEqual(ok.exitCode, 2, shown(ok));
      assert.ok(!ok.stdout.some((l) => l.startsWith('[S2-WROTE]')));

      const { repo, touched } = registryRepo(c, { writes: true });
      const r = await pipeline(repo.root);
      assert.equal(r.exitCode, 2, shown(r));
      const wrote = r.stdout.filter((l) => l.startsWith('[S2-WROTE]'));
      assert.equal(wrote.length, 1, shown(r));
      assert.ok(/** @type {string} */ (wrote[0]).startsWith(`[S2-WROTE] ${touched} was changed in the checkout during check (1 path(s): ${touched}); the checks that started a program: registries`), shown(r));
      cleanup();
    }),
    { numRuns: 8 },
  );
});

/**
 * @param {string[]} lines
 * @returns {string[]} the lines without the notice of the registries check that holds a run time
 */
function untimed(lines) {
  return lines.filter((l) => !/^registry \S+: \d+ file\(s\) regenerated and compared with the work tree \(\d+\.\d s\)$/.test(l));
}

test('P1 with registries: two runs give the same lines and the same report bytes', async () => {
  await fc.assert(
    fc.asyncProperty(registryCase, fc.integer({ min: 1, max: 16 }), fc.integer({ min: 1, max: 16 }), async (c, one, two) => {
      const { repo } = registryRepo(c, { writes: false });
      const first = await pipeline(repo.root, { concurrency: one });
      assert.notEqual(first.exitCode, 2, shown(first));
      const second = await pipeline(repo.root, { concurrency: two });
      assert.equal(second.exitCode, first.exitCode);
      assert.deepEqual(second.stdout, first.stdout);
      assert.deepEqual(untimed(second.stderr), untimed(first.stderr));
      assert.equal(second.text, first.text);
      cleanup();
    }),
    { numRuns: 8 },
  );
});
