import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { replay } from '../../src/learn/replay.mjs';
import { createRepo } from '../support/model-fixture.mjs';
import { ENGINE_ID, VIOLATION, cleanup, cloneOf, directRuns, headDay, treeState } from '../support/learn-fixture.mjs';

after(cleanup);

const FILES = ['src/a.ts', 'src/b.ts'];

/** One step of a history: write a file with or without the violating line, or delete it. */
const step = fc.record({ file: fc.constantFrom(...FILES), action: fc.constantFrom('add', 'clean', 'delete') });

test('P15: a replay report says "fires on the commit and not on its parent" exactly when direct runs on both commits say so', async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 4 }), async (steps) => {
      const repo = createRepo();
      /** @type {string[]} */
      const commits = [repo.git(['rev-parse', 'HEAD'])];
      for (const s of steps) {
        if (s.action === 'delete') {
          if (repo.git(['ls-files', '--', s.file]) !== '') repo.remove(s.file);
        } else {
          repo.put(s.file, s.action === 'add' ? `export const v = 1;\n${VIOLATION}` : 'export const v = 1;\n');
        }
        commits.push(repo.commit(`${s.action} ${s.file}`));
      }
      const direct = directRuns(cloneOf(repo.root), ENGINE_ID);
      const before = treeState(repo.root);
      const replayed = replay({ root: repo.root, guardrail: ENGINE_ID, since: 1, today: headDay(repo.root) });
      for (const sha of commits) await direct(sha);
      const { results } = await replayed;
      assert.deepEqual(results.map((x) => x.report.commit.sha), commits);
      for (let i = 1; i < commits.length; i++) {
        const sha = /** @type {string} */ (commits[i]);
        const parent = /** @type {string} */ (commits[i - 1]);
        const r = results[i];
        const onCommit = await direct(sha);
        const onParent = await direct(parent);
        assert.deepEqual(r?.report, { schema_version: 2, guardrail: ENGINE_ID, commit: { sha, fires: onCommit }, parent: { sha: parent, fires: onParent } });
        assert.equal(r?.newly, onCommit && !onParent);
      }
      assert.deepEqual(treeState(repo.root), before);
    }),
    { numRuns: 6 },
  );
});
