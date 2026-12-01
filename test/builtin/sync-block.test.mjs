import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { listFiles } from '../../src/base/git.mjs';
import { check as sync, codeSpan, enforcementRows, findBlocks, replaceBlock, writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { loadModel } from '../../src/model/load.mjs';
import { TODAY, createRepo, tempDir } from '../support/model-fixture.mjs';
import { cleanup, contextFor, evidenceRepo, toolErrorOf, withoutWrites } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-SYNC';
const TARGET = 'AGENTS.md';
const BEGIN = '<!-- square2:begin enforcement -->';
const END = '<!-- square2:end enforcement -->';
const MARKER = { lines: 5, patterns: [], names: [], exclude: [], block_begin: 'square2:begin', block_end: 'square2:end', why: 'blocks' };

/**
 * @param {(m: any) => void} [edit]
 * @param {string} [text]
 */
function enforcementRepo(edit, text = `# Agents\n\n${BEGIN}\n${END}\n\nHand-written text.\n`) {
  return evidenceRepo((m) => {
    m.policy.enforcement_file = TARGET;
    m.files[TARGET] = text;
    if (edit) edit(m);
  });
}

/**
 * @param {{ root: string }} repo
 * @param {import('../../src/model/load.mjs').Model} model
 */
async function write(repo, model) {
  return writeEnforcementBlock({ root: repo.root, model, files: await listFiles(repo.root) });
}

/**
 * @param {Array<Record<string, any>>} guardrails
 * @param {string} check
 * @returns {any} the parts of a model that the rows read
 */
function fakeModel(guardrails, check = 'square2 check') {
  return { policy: { commands: { check, generate: 'square2 generate' } }, guardrails };
}

/**
 * @param {string} id
 * @param {Record<string, any>} extra
 */
function guardrail(id, extra = {}) {
  return { id, kind: 'engine', state: 'enforce', layer: 'gate', law: 'A law.', ...extra };
}

test('a line break in an id, a law or a command is [S2-MODEL] naming the guardrail and the field', () => {
  /** @type {Array<[any, RegExp]>} */
  const cases = [
    [fakeModel([guardrail('S2-A-B\u2028x')]), /guardrail S2-A-B\u2028x: id holds a line break/],
    [fakeModel([guardrail('S2-A-B', { law: 'one\rtwo' })]), /guardrail S2-A-B: law holds a line break/],
    [fakeModel([guardrail('S2-A-B', { kind: 'external', check: { external: 'test', command: 'run x\n<!-- square2:end enforcement -->' } })]), /guardrail S2-A-B: check\.command holds a line break/],
    [fakeModel([guardrail('S2-A-B', { state: 'observe' })], 'gate\u2029run'), /guardrail S2-A-B: policy\.commands\.check holds a line break/],
  ];
  for (const [model, message] of cases) {
    assert.throws(() => enforcementRows(model), (err) => err instanceof Error && /** @type {any} */ (err).code === 'S2-MODEL' && message.test(err.message));
  }
  assert.doesNotThrow(() => enforcementRows(fakeModel([guardrail('S2-A-B', { state: 'retired', law: 'old\nlaw' })])), 'a guardrail outside the block is not read');
});

test('the writer writes nothing when a text has a line break', async () => {
  const repo = enforcementRepo();
  const before = readFileSync(join(repo.root, TARGET));
  const ctx = await contextFor(repo, [ID], {
    model: (m) => ({ ...m, guardrails: m.guardrails.map((g) => (g.id === 'S2-TESTS-RUN' ? { ...g, check: { external: 'test', command: 'npm test\n<!-- square2:end enforcement -->' } } : g)) }),
  });
  const err = await toolErrorOf(() => write(repo, ctx.model));
  assert.equal(err.code, 'S2-MODEL');
  assert.match(err.message, /guardrail S2-TESTS-RUN: check\.command/);
  assert.deepEqual(readFileSync(join(repo.root, TARGET)), before);
  assert.equal((await toolErrorOf(() => sync.check(ctx))).code, 'S2-MODEL');
});

test('a command is a code span one backtick longer than its longest run, padded when it starts or ends with one', () => {
  assert.equal(codeSpan('npm test'), '`npm test`');
  assert.equal(codeSpan('a`b'), '``a`b``');
  assert.equal(codeSpan('`x'), '`` `x ``');
  assert.equal(codeSpan('x``'), '``` x`` ```');
  assert.equal(codeSpan('a ``` b'), '````a ``` b````');
  assert.equal(codeSpan('a | b'), '`a \\| b`');
  const [row] = enforcementRows(fakeModel([guardrail('S2-A-B', { kind: 'external', check: { external: 'test', command: '`run` | x' } })])).slice(2);
  assert.equal(row, '| `S2-A-B` | enforce | A law. | `` `run` \\| x `` |');
});

test('a law is plain text: only | is escaped', () => {
  const law = 'Keep <!-- this --> & <b>that</b> | always.';
  const [row] = enforcementRows(fakeModel([guardrail('S2-A-B', { law })])).slice(2);
  assert.equal(row, '| `S2-A-B` | enforce | Keep <!-- this --> & <b>that</b> \\| always. | `square2 check` |');
});

const FRAGMENT = fc.constantFrom('|', '`', '``', '```', 'run', ' ', 'x', BEGIN, END, '<!--', '-->', 'square2:end enforcement', '\\');
const TEXT = fc.array(FRAGMENT, { minLength: 1, maxLength: 8 }).map((parts) => parts.join('')).filter((t) => /\S/.test(t));
const LAW = fc.array(fc.constantFrom('|', '<!--', '-->', 'Keep', ' ', 'a', END, '`'), { minLength: 1, maxLength: 8 }).map((parts) => parts.join('')).filter((t) => /\S/.test(t));
const EOL = fc.constantFrom('\n', '\r\n');
const OUTSIDE = fc.array(fc.tuple(fc.stringMatching(/^[a-z #|<>!-]{0,12}$/), EOL).map(([l, e]) => l + e), { maxLength: 4 }).map((ls) => ls.join(''));

test('P18 with hostile texts: the block holds one pair of markers, a second write changes nothing', () => {
  const dir = tempDir('square2-sync-p18-');
  fc.assert(fc.property(fc.boolean(), OUTSIDE, EOL, OUTSIDE, TEXT, TEXT, LAW, LAW, (bom, head, eol, tail, check, command, law1, law2) => {
    const model = fakeModel([
      guardrail('S2-A-B', { law: law1 }),
      guardrail('S2-C-D', { kind: 'external', state: 'observe', law: law2, check: { external: 'test', command } }),
    ], check);
    const rows = enforcementRows(model);
    for (const row of rows) assert.doesNotMatch(row, /[\n\r\u2028\u2029]/);
    const prefix = `${bom ? '﻿' : ''}${head}${BEGIN}${eol}`;
    const suffix = `${END}${eol}${tail}`;
    const once = replaceBlock(Buffer.from(`${prefix}stale${eol}${suffix}`, 'utf8'), 'square2:begin', 'square2:end', 'enforcement', rows);
    assert.ok(once);
    const twice = replaceBlock(once.bytes, 'square2:begin', 'square2:end', 'enforcement', rows);
    assert.ok(twice, 'the written file still has exactly one block');
    assert.equal(twice.changed, false);
    assert.deepEqual(once.bytes.subarray(0, Buffer.byteLength(prefix)), Buffer.from(prefix, 'utf8'));
    assert.deepEqual(once.bytes.subarray(once.bytes.length - Buffer.byteLength(suffix)), Buffer.from(suffix, 'utf8'));
    writeFileSync(join(dir, 'f.md'), once.bytes);
    const found = findBlocks(dir, MARKER, ['f.md']);
    assert.deepEqual(found.findings, []);
    assert.deepEqual(found.blocks.map((b) => b.id), ['enforcement']);
  }), { numRuns: 300 });
});

test('P18 with hostile texts through the writer and the check', async () => {
  const samples = fc.sample(fc.tuple(TEXT, TEXT, LAW), { numRuns: 3, seed: 1818 });
  for (const [check, command, law] of samples) {
    const repo = enforcementRepo((m) => {
      m.policy.commands = { check, generate: 'square2 generate' };
      m.guardrails = m.guardrails.map((/** @type {any} */ g) => (g.id === 'S2-TESTS-RUN' ? { ...g, law, check: { external: 'test', command } } : g));
    }, `﻿top\r\n${BEGIN}\r\n${END}\nend\r\n`);
    const ctx = await contextFor(repo, [ID]);
    assert.deepEqual(await write(repo, ctx.model), { changed: true, problems: [] });
    const once = readFileSync(join(repo.root, TARGET));
    assert.deepEqual(await write(repo, ctx.model), { changed: false, problems: [] });
    assert.deepEqual(readFileSync(join(repo.root, TARGET)), once);
    assert.deepEqual(await withoutWrites(repo.root, () => sync.check(ctx)), { findings: [], version: 'builtin', unknown: [] });
    assert.ok(once.toString('utf8').startsWith(`﻿top\r\n${BEGIN}\r\n`));
    assert.ok(once.toString('utf8').endsWith(`${END}\nend\r\n`));
  }
});

test('without an architecture file and an enforcement file the writer has nothing to do', async () => {
  const bare = createRepo();
  const model = await loadModel(bare.root, { today: TODAY });
  assert.deepEqual(model.diagnostics, []);
  assert.equal(model.architecture, null);
  assert.deepEqual(await writeEnforcementBlock({ root: bare.root, model, files: await listFiles(bare.root) }), { changed: false, problems: [] });

  const named = createRepo((m) => {
    m.policy.enforcement_file = TARGET;
    m.files[TARGET] = `${BEGIN}\n${END}\n`;
  });
  const withFile = await loadModel(named.root, { today: TODAY });
  assert.deepEqual(withFile.diagnostics, []);
  const err = await toolErrorOf(() => writeEnforcementBlock({ root: named.root, model: withFile, files: [TARGET] }));
  assert.equal(err.code, 'S2-MODEL');
  const ctx = { root: bare.root, mode: /** @type {const} */ ('tree'), model, guardrails: [/** @type {any} */ ({ id: ID, kind: 'builtin', state: 'enforce' })], files: () => listFiles(bare.root), base: null, run: /** @type {any} */ (null), notice: () => {} };
  assert.equal((await toolErrorOf(() => sync.check(ctx))).code, 'S2-MODEL', 'the check still needs the architecture file');
});

test('a path that is no regular file inside the tree is not read', async () => {
  const outside = tempDir('square2-sync-outside-');
  writeFileSync(join(outside, 'blocks.md'), '<!-- square2:begin stray -->\n');
  const repo = evidenceRepo();
  symlinkSync(join(outside, 'blocks.md'), join(repo.root, 'linked.md'));
  assert.deepEqual(findBlocks(repo.root, MARKER, ['linked.md', 'missing.md']), { blocks: [], findings: [] });
  const ctx = await contextFor(repo, [ID]);
  const res = await sync.check({ ...ctx, files: async () => ['linked.md', ...(await ctx.files())] });
  assert.deepEqual(res.findings, []);
});

test('the fingerprints of different faults differ', async () => {
  const repo = enforcementRepo((m) => {
    m.files['docs/blocks.md'] = [
      '<!-- square2:begin enforcement -->',
      '<!-- square2:begin inner -->',
      '<!-- square2:end inner -->',
      '<!-- square2:end other -->',
      '<!-- square2:begin Enforcement -->',
      '# square2:begin open-forever',
      '',
    ].join('\n');
  }, `${BEGIN}\nstale\n${END}\n`);
  const ctx = await contextFor(repo, [ID]);
  const { findings } = await sync.check(ctx);
  const final = finalizeFindings(findings, ctx.guardrails);
  assert.equal(final.length, 6);
  assert.equal(new Set(final.map((f) => f.fingerprint)).size, final.length);
});
