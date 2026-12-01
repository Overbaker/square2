import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { listFiles } from '../../src/base/git.mjs';
import { codeSpan, writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { cleanup, contextFor, evidenceRepo, toolErrorOf } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-SYNC';
const TARGET = 'docs/AGENTS.md';
const BEGIN = '<!-- square2:begin enforcement -->';
const END = '<!-- square2:end enforcement -->';

function enforcementRepo() {
  return evidenceRepo((m) => {
    m.policy.enforcement_file = TARGET;
    m.files[TARGET] = `# Agents\r\n\uFEFF\n${BEGIN}\n${END}\nkeep these bytes\r\n`;
  });
}

/**
 * Run `work` while every write through a file descriptor gives `fail(fd, data)`.
 * @template T
 * @param {(original: typeof fs.writeFileSync, fd: number, data: any) => void} fail
 * @param {() => Promise<T>} work
 * @returns {Promise<T>}
 */
async function withFailingWrite(fail, work) {
  const original = fs.writeFileSync;
  fs.writeFileSync = /** @type {typeof fs.writeFileSync} */ ((file, data, ...rest) => {
    if (typeof file === 'number') return fail(original, file, data);
    return original(file, data, ...rest);
  });
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    fs.writeFileSync = original;
    syncBuiltinESMExports();
  }
}

test('a write that fails half way leaves the old bytes and no other file in the directory', async () => {
  const repo = enforcementRepo();
  const ctx = await contextFor(repo, [ID]);
  const files = await listFiles(repo.root);
  const abs = join(repo.root, TARGET);
  const before = readFileSync(abs);
  const listing = readdirSync(join(repo.root, 'docs')).sort();
  const err = await withFailingWrite((original, fd, data) => {
    original(fd, Buffer.from(data).subarray(0, 10));
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', errno: -28 });
  }, () => toolErrorOf(() => writeEnforcementBlock({ root: repo.root, model: ctx.model, files })));
  assert.equal(err.code, 'S2-TOOL');
  assert.equal(err.message, `cannot write ${TARGET} (ENOSPC)`);
  assert.doesNotMatch(err.message, new RegExp(repo.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(readFileSync(abs), before);
  assert.deepEqual(readdirSync(join(repo.root, 'docs')).sort(), listing);
});

test('an error that is no error of the operating system is not turned into [S2-TOOL], and the new file is removed', async () => {
  const repo = enforcementRepo();
  const ctx = await contextFor(repo, [ID]);
  const files = await listFiles(repo.root);
  const abs = join(repo.root, TARGET);
  const before = readFileSync(abs);
  const listing = readdirSync(join(repo.root, 'docs')).sort();
  await assert.rejects(
    withFailingWrite(() => { throw new TypeError('a bug'); }, () => writeEnforcementBlock({ root: repo.root, model: ctx.model, files })),
    (err) => err instanceof TypeError && err.message === 'a bug',
  );
  assert.deepEqual(readFileSync(abs), before);
  assert.deepEqual(readdirSync(join(repo.root, 'docs')).sort(), listing);
});

test('the new file takes the mode of the old one and replaces it', async () => {
  const repo = enforcementRepo();
  const abs = join(repo.root, TARGET);
  chmodSync(abs, 0o640);
  const ctx = await contextFor(repo, [ID]);
  const listing = readdirSync(join(repo.root, 'docs')).sort();
  assert.deepEqual(await writeEnforcementBlock({ root: repo.root, model: ctx.model, files: await listFiles(repo.root) }), { changed: true, problems: [] });
  assert.equal(statSync(abs).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(join(repo.root, 'docs')).sort(), listing);
  const text = readFileSync(abs, 'utf8');
  assert.ok(text.startsWith(`# Agents\r\n\uFEFF\n${BEGIN}\n| Guardrail |`));
  assert.ok(text.endsWith(`${END}\nkeep these bytes\r\n`));
});

test('codeSpan finds the longest run of backticks without running out of stack', () => {
  const text = '`a'.repeat(200_000);
  assert.equal(codeSpan(text), `\`\` ${text} \`\``);
  assert.equal(codeSpan(`a${'`'.repeat(5)}b\`\`c`), '``````a`````b``c``````');
});
