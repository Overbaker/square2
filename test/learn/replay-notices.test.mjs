import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { replay } from '../../src/learn/replay.mjs';
import { TODAY, cleanup, createRepo, decision, engineGuardrail } from '../support/model-fixture.mjs';

after(cleanup);

test('a replay gives an equal notice line once, though it runs the check on the commit, its parent and the fixtures', async () => {
  const id = 'S2-CMD-ABS';
  const print = 'const p = require("node:path"); const r = process.env.SQUARE2_ROOT; if (require("node:fs").existsSync(p.join(r, "src/bad.ts"))) console.log(JSON.stringify({ path: p.join(r, "src/bad.ts"), subject: "in " + r }))';
  const repo = createRepo((m) => {
    m.guardrails.push({ ...engineGuardrail(), id, proof: decision(id, 'no-vendor'), check: { engine: 'command', options: { argv: ['node', '-e', print] } }, scope: ['src/**'], instead: 'fix it' });
    m.files[`.square2/fixtures/${id}/bad/src/bad.ts`] = 'export {};\n';
    m.files[`.square2/fixtures/${id}/good/src/a.ts`] = 'export {};\n';
  });
  repo.put('src/bad.ts', 'export {};\n');
  const commit = repo.commit('a file that the command reports');
  /** @type {string[]} */
  const notices = [];
  const { results } = await replay({ root: repo.root, guardrail: id, commit, today: TODAY, notice: (l) => { notices.push(l); } });
  assert.equal(results[0]?.report.commit.fires, true);
  const own = `notice: guardrail ${id}: a subject of its command holds the path of the checkout, so its fingerprints differ between checkouts; print paths relative to the root`;
  assert.equal(notices.filter((l) => l === own).length, 1, notices.join('\n'));
  assert.equal(new Set(notices).size, notices.length, notices.join('\n'));
});
