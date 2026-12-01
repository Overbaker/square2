import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { listFiles } from '../../src/base/git.mjs';
import { check as sync, codeSpan, enforcementRows, writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { cleanup, contextFor, evidenceRepo, toolErrorOf, withoutWrites } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-SYNC';
const TARGET = 'AGENTS.md';
const BEGIN = '<!-- square2:begin enforcement -->';
const END = '<!-- square2:end enforcement -->';

/** @param {(m: any) => void} [edit] */
function enforcementRepo(edit) {
  return evidenceRepo((m) => {
    m.policy.enforcement_file = TARGET;
    m.files[TARGET] = `# Agents\n\n${BEGIN}\n${END}\n`;
    if (edit) edit(m);
  });
}

test('a write of the enforcement file that fails is [S2-TOOL] naming the file and the code', async () => {
  const repo = enforcementRepo();
  const ctx = await contextFor(repo, [ID]);
  const files = await listFiles(repo.root);
  const before = readFileSync(join(repo.root, TARGET));
  const original = fs.writeFileSync;
  const target = join(repo.root, TARGET);
  fs.writeFileSync = /** @type {typeof fs.writeFileSync} */ ((file, ...rest) => {
    if (typeof file === 'number') throw Object.assign(new Error(`EROFS: read-only file system, write '${target}'`), { code: 'EROFS', errno: -30 });
    return original(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const err = await toolErrorOf(() => writeEnforcementBlock({ root: repo.root, model: ctx.model, files }));
    assert.equal(err.code, 'S2-TOOL');
    assert.equal(err.message, `cannot write ${TARGET} (EROFS)`);
  } finally {
    fs.writeFileSync = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(join(repo.root, TARGET)), before);
  assert.deepEqual(await writeEnforcementBlock({ root: repo.root, model: ctx.model, files }), { changed: true, problems: [] });
});

test('a command that starts and ends with a space keeps its spaces', async () => {
  assert.equal(codeSpan(' x '), '`  x  `');
  assert.equal(codeSpan(' x'), '` x`');
  assert.equal(codeSpan('x '), '`x `');
  assert.equal(codeSpan('   '), '`   `');
  assert.equal(codeSpan(' `x` '), '``  `x`  ``');
  const repo = enforcementRepo((m) => {
    m.guardrails = m.guardrails.map((/** @type {any} */ g) => (g.id === 'S2-TESTS-RUN' ? { ...g, check: { external: 'test', command: ' x ' } } : g));
  });
  const ctx = await contextFor(repo, [ID]);
  assert.ok(enforcementRows(ctx.model).includes(`| \`S2-TESTS-RUN\` | enforce | ${ctx.model.guardrails.find((g) => g.id === 'S2-TESTS-RUN')?.law} | \`  x  \` |`));
  const files = await listFiles(repo.root);
  assert.deepEqual(await writeEnforcementBlock({ root: repo.root, model: ctx.model, files }), { changed: true, problems: [] });
  const once = readFileSync(join(repo.root, TARGET));
  assert.deepEqual(await writeEnforcementBlock({ root: repo.root, model: ctx.model, files }), { changed: false, problems: [] });
  assert.deepEqual(readFileSync(join(repo.root, TARGET)), once);
  assert.deepEqual((await withoutWrites(repo.root, () => sync.check(ctx))).findings, []);
});
