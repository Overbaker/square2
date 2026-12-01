import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { check as sync, enforcementRows, replaceBlock, writeEnforcementBlock } from '../../src/checks/builtin/sync.mjs';
import { listFiles } from '../../src/base/git.mjs';
import { decision } from '../support/model-fixture.mjs';
import { assertShape, cleanup, contextFor, evidenceRepo, toolErrorOf, withoutWrites } from '../support/evidence-fixture.mjs';

after(cleanup);

const ID = 'ARCH-SYNC';
const TARGET = 'AGENTS.md';
const BEGIN = '<!-- square2:begin enforcement -->';
const END = '<!-- square2:end enforcement -->';

/**
 * @param {{ root: string }} repo
 * @param {readonly string[]} [ids]
 */
async function run(repo, ids = [ID]) {
  const ctx = await contextFor(repo, ids);
  const res = await withoutWrites(repo.root, () => sync.check(ctx));
  assertShape(res.findings, ID);
  assert.deepEqual(res.unknown, []);
  return res.findings;
}

/**
 * @param {import('../../src/checks/index.mjs').RawFinding[]} findings
 * @returns {string[]} `[ID] path:line message`, in the order of the check
 */
function located(findings) {
  return findings.map((f) => `[${f.guardrail}] ${f.path}${f.line ? `:${f.line}` : ''} ${f.message}`);
}

/**
 * A repository whose policy names AGENTS.md as the enforcement file, with an empty block.
 * @param {(m: any) => void} [edit]
 * @param {string} [text]
 */
function enforcementRepo(edit, text = `# Agents\n\n${BEGIN}\n${END}\n\nHand-written text.\n`) {
  return evidenceRepo((m) => {
    m.policy.enforcement_file = TARGET;
    m.policy.commands = { check: 'npm run gate', generate: 'npm run gate:generate' };
    m.files[TARGET] = text;
    if (edit) edit(m);
  });
}

/** @param {{ root: string }} repo */
async function write(repo) {
  const ctx = await contextFor(repo, [ID]);
  return writeEnforcementBlock({ root: repo.root, model: ctx.model, files: await listFiles(repo.root) });
}

test('block markers are checked: nested, unclosed, mismatched and malformed ids', async () => {
  const repo = evidenceRepo((m) => {
    m.files['docs/ok.md'] = '# x\n';
    m.files['docs/blocks.md'] = [
      '<!-- square2:begin enforcement -->',
      '<!-- square2:begin inner -->',
      '<!-- square2:end inner -->',
      '<!-- square2:end other -->',
      '<!-- square2:begin Enforcement -->',
      '# square2:begin open-forever',
      '',
    ].join('\n');
  });
  const findings = await run(repo);
  assert.deepEqual(located(findings), [
    '[ARCH-SYNC] docs/blocks.md:2 opens block inner inside block enforcement',
    '[ARCH-SYNC] docs/blocks.md:4 closes block other, which is not open',
    '[ARCH-SYNC] docs/blocks.md:5 has a block marker with the id "Enforcement", which is not a lower-case id',
    '[ARCH-SYNC] docs/blocks.md:6 opens block open-forever, which is never closed',
    '[ARCH-SYNC] docs/blocks.md:2 marks block inner, but no block generator exists',
  ]);
  assert.ok(findings.every((f) => f.path === 'docs/blocks.md' && typeof f.line === 'number'));
  assert.equal(findings[4]?.instead, 'remove the markers, or declare policy.enforcement_file for an enforcement block');
  assert.deepEqual(findings.map((f) => f.subject), [
    'block inner opens inside block enforcement',
    'block other closes without being open',
    'block marker with the malformed id "Enforcement"',
    'block open-forever is never closed',
    'block inner has no generator',
  ]);
});

test('the check passes when no markers exist', async () => {
  assert.deepEqual(await run(evidenceRepo()), []);
});

test('the enforcement block lists the laws: enforce first, then observe, each sorted by id', async () => {
  const repo = enforcementRepo((m) => {
    m.guardrails.push(
      { id: 'ARCH-POLICY', kind: 'builtin', state: 'enforce', layer: 'gate', class: 'invariant', level: 1, owner: 'team-core', law: 'A weaker model needs an approval.', proof: decision('ARCH-POLICY', 'units') },
      { id: 'S2-DOCS-READ', kind: 'external', state: 'observe', layer: 'review', class: 'crutch', level: 4, owner: 'team-core', law: 'Docs say a | b.', proof: decision('S2-DOCS-READ', 'units'), check: { external: 'prose' } },
      { id: 'S2-PIPE-RUN', kind: 'external', state: 'observe', layer: 'tests', class: 'invariant', level: 3, owner: 'team-core', law: 'Pipes pass.', proof: decision('S2-PIPE-RUN', 'units'), check: { external: 'test', command: 'a | b' } },
      { id: 'S2-OLD-RULE', kind: 'external', state: 'retired', layer: 'tests', class: 'invariant', level: 3, owner: 'team-core', law: 'Gone.', proof: null, check: { external: 'test' } },
    );
  });
  const ctx = await contextFor(repo, [ID]);
  const law = (/** @type {string} */ id) => ctx.model.guardrails.find((g) => g.id === id)?.law;
  assert.deepEqual(enforcementRows(ctx.model), [
    '| Guardrail | State | Law | Checked by |',
    '| --- | --- | --- | --- |',
    `| \`ARCH-EXPORTS\` | enforce | ${law('ARCH-EXPORTS')} | \`npm run gate\` |`,
    `| \`ARCH-GENERATED\` | enforce | ${law('ARCH-GENERATED')} | \`npm run gate\` |`,
    `| \`ARCH-LEDGER\` | enforce | ${law('ARCH-LEDGER')} | \`npm run gate\` |`,
    '| `ARCH-POLICY` | enforce | A weaker model needs an approval. | `square2 judge` |',
    `| \`ARCH-RESERVED\` | enforce | ${law('ARCH-RESERVED')} | \`npm run gate\` |`,
    `| \`ARCH-SYNC\` | enforce | ${law('ARCH-SYNC')} | \`npm run gate\` |`,
    `| \`ARCH-TSCONFIG\` | enforce | ${law('ARCH-TSCONFIG')} | \`npm run gate\` |`,
    `| \`ARCH-UNIT\` | enforce | ${law('ARCH-UNIT')} | \`npm run gate\` |`,
    '| `S2-NO-VENDOR` | enforce | Application code does not import the vendor package. | `npm run gate` |',
    '| `S2-TESTS-RUN` | enforce | The unit tests pass before a change lands. | `npm test` |',
    '| `S2-DOCS-READ` | observe | Docs say a \\| b. | no command |',
    '| `S2-PIPE-RUN` | observe | Pipes pass. | `a \\| b` |',
  ]);
});

test('scenario: Stale block', async () => {
  const repo = enforcementRepo((m) => {
    m.guardrails = m.guardrails.map((/** @type {any} */ g) => (g.id === 'S2-TESTS-RUN' ? { ...g, state: 'observe' } : g));
  });
  assert.deepEqual(await write(repo), { changed: true, problems: [] });
  repo.git(['add', '-A']);
  repo.commit('block');
  assert.deepEqual(await run(repo), []);
  const guardrails = JSON.parse(readFileSync(join(repo.root, '.square2/guardrails.json'), 'utf8'));
  guardrails.guardrails = guardrails.guardrails.map((/** @type {any} */ g) => (g.id === 'S2-TESTS-RUN' ? { ...g, state: 'enforce' } : g));
  repo.write('guardrails', guardrails);
  assert.deepEqual(await run(repo), [{
    guardrail: ID,
    path: TARGET,
    subject: 'enforcement block is stale',
    message: 'has a stale enforcement block',
    instead: 'regenerate it with npm run gate:generate',
  }]);
  assert.deepEqual(await write(repo), { changed: true, problems: [] });
  assert.deepEqual(await run(repo), []);
  assert.deepEqual(await write(repo), { changed: false, problems: [] });
});

test('the writer changes only the bytes between the marker lines', async () => {
  const text = `﻿${BEGIN}\r\nstale row\r\n${END}\nmixed\r\nends\n`;
  const repo = enforcementRepo(undefined, text);
  const result = await write(repo);
  assert.deepEqual(result, { changed: true, problems: [] });
  const after = readFileSync(join(repo.root, TARGET), 'utf8');
  const rows = enforcementRows((await contextFor(repo, [ID])).model);
  assert.equal(after, `﻿${BEGIN}\r\n${rows.map((r) => `${r}\r\n`).join('')}${END}\nmixed\r\nends\n`);
  assert.deepEqual(await run(repo), []);
});

test('an enforcement file that is not tracked, or has not exactly one block, is a finding; the writer writes nothing', async () => {
  const untracked = enforcementRepo();
  untracked.git(['rm', '-q', '--cached', '--', TARGET]);
  const findings = await run(untracked);
  assert.deepEqual(findings.map((f) => [f.path, f.subject, f.message]), [[TARGET, 'enforcement_file is no tracked regular file', `is policy.enforcement_file and names ${TARGET}, which is not tracked`]]);
  const before = readFileSync(join(untracked.root, TARGET));
  const written = await write(untracked);
  assert.equal(written.changed, false);
  assert.equal(written.problems.length, 1);
  assert.match(written.problems[0] ?? '', /^\[ARCH-SYNC\] AGENTS\.md is policy\.enforcement_file and names AGENTS\.md, which is not tracked — Instead: /);
  assert.deepEqual(readFileSync(join(untracked.root, TARGET)), before);

  const twice = enforcementRepo(undefined, `${BEGIN}\n${END}\n${BEGIN}\n${END}\n`);
  assert.deepEqual((await run(twice)).map((f) => [f.path, f.subject]), [[TARGET, 'enforcement block is not one pair of markers']]);
  const none = enforcementRepo(undefined, '# Agents\n');
  assert.deepEqual((await run(none)).map((f) => f.subject), ['enforcement block is not one pair of markers']);
  const nested = enforcementRepo(undefined, `${BEGIN}\n<!-- square2:begin inner -->\n${END}\n`);
  const nestedFindings = await run(nested);
  assert.deepEqual(nestedFindings.map((f) => [f.path, f.line, f.subject]), [
    [TARGET, 2, 'block inner opens inside block enforcement'],
    [TARGET, 3, 'block enforcement closes without being open'],
  ]);
  const nestedBefore = readFileSync(join(nested.root, TARGET));
  assert.equal((await write(nested)).changed, false);
  assert.deepEqual(readFileSync(join(nested.root, TARGET)), nestedBefore);
});

test('a block of another id or file has no generator', async () => {
  const repo = enforcementRepo((m) => {
    m.files['docs/other.md'] = '<!-- square2:begin enforcement -->\n<!-- square2:end enforcement -->\n';
  });
  await write(repo);
  const findings = await run(repo);
  assert.deepEqual(findings.map((f) => [f.path, f.line, f.subject, f.instead]), [
    ['docs/other.md', 1, 'block enforcement has no generator', `remove the markers; only the enforcement block of ${TARGET} is generated`],
  ]);
});

test('the check returns no finding for an id it was not given', async () => {
  const repo = enforcementRepo((m) => { m.files['docs/bad.md'] = '<!-- square2:begin x -->\n'; });
  assert.deepEqual(await sync.check(await contextFor(repo, ['ARCH-RESERVED', 'ARCH-LEDGER'])), { findings: [], version: 'builtin', unknown: [] });
});

test('a file that cannot be read is [S2-TOOL]', async (t) => {
  if (process.getuid?.() === 0) {
    t.skip('root reads every file');
    return;
  }
  const repo = enforcementRepo();
  const { chmodSync } = await import('node:fs');
  chmodSync(join(repo.root, TARGET), 0o000);
  try {
    const ctx = await contextFor(repo, [ID]);
    assert.equal((await toolErrorOf(() => sync.check(ctx))).code, 'S2-TOOL');
  } finally {
    chmodSync(join(repo.root, TARGET), 0o644);
  }
});

const EOL = fc.constantFrom('\n', '\r\n');
const LINE = fc.stringMatching(/^[a-z #|<>!-]{0,12}$/);
const LINES = fc.array(fc.tuple(LINE, EOL).map(([l, e]) => l + e), { maxLength: 6 }).map((ls) => ls.join(''));
const ROWS = fc.array(fc.stringMatching(/^[a-z |`\\]{0,10}$/), { maxLength: 5 });

test('P18: writing the block twice equals writing it once, and bytes outside the markers never change', () => {
  fc.assert(fc.property(fc.boolean(), LINES, EOL, LINES, EOL, LINES, fc.boolean(), ROWS, (bom, head, beginEol, inside, endEol, rest, lastLine, rows) => {
    const tail = lastLine ? '' : rest;
    const before = `${bom ? '﻿' : ''}${head}${BEGIN}${beginEol}${inside}${END}${lastLine ? '' : endEol}${tail}`;
    const bytes = Buffer.from(before, 'utf8');
    const once = replaceBlock(bytes, 'square2:begin', 'square2:end', 'enforcement', rows);
    assert.ok(once);
    const twice = replaceBlock(once.bytes, 'square2:begin', 'square2:end', 'enforcement', rows);
    assert.ok(twice);
    assert.equal(twice.changed, false);
    assert.deepEqual(twice.bytes, once.bytes);
    const prefix = Buffer.from(`${bom ? '﻿' : ''}${head}${BEGIN}${beginEol}`, 'utf8');
    const suffix = Buffer.from(`${END}${lastLine ? '' : endEol}${tail}`, 'utf8');
    assert.deepEqual(once.bytes.subarray(0, prefix.length), prefix);
    assert.deepEqual(once.bytes.subarray(once.bytes.length - suffix.length), suffix);
    assert.equal(once.bytes.subarray(prefix.length, once.bytes.length - suffix.length).toString('utf8'), rows.map((r) => r + beginEol).join(''));
  }), { numRuns: 300 });
});

test('P18 through the writer: a file with a byte-order mark and mixed line ends', async () => {
  const samples = fc.sample(fc.tuple(LINES, EOL, LINES, LINES), { numRuns: 4, seed: 18 });
  for (const [head, beginEol, inside, tail] of samples) {
    const text = `﻿${head}${BEGIN}${beginEol}${inside}${END}\r\n${tail}`;
    const repo = enforcementRepo(undefined, text);
    await write(repo);
    const once = readFileSync(join(repo.root, TARGET));
    assert.deepEqual(await write(repo), { changed: false, problems: [] });
    assert.deepEqual(readFileSync(join(repo.root, TARGET)), once);
    const prefix = Buffer.from(`﻿${head}${BEGIN}${beginEol}`, 'utf8');
    const suffix = Buffer.from(`${END}\r\n${tail}`, 'utf8');
    assert.deepEqual(once.subarray(0, prefix.length), prefix);
    assert.deepEqual(once.subarray(once.length - suffix.length), suffix);
  }
});

test('the check never writes, also with a stale block', async () => {
  const repo = enforcementRepo(undefined, `${BEGIN}\nold\n${END}\n`);
  writeFileSync(join(repo.root, 'notes.md'), 'x\n');
  const findings = await run(repo);
  assert.deepEqual(findings.map((f) => f.subject), ['enforcement block is stale']);
  assert.equal(readFileSync(join(repo.root, TARGET), 'utf8'), `${BEGIN}\nold\n${END}\n`);
});
