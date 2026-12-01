import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { check, PATTERN_TIMEOUTS } from '../../src/checks/engines/pattern.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';

after(cleanupEngineTemps);

/** @param {string} id @param {string} pattern @param {Record<string, unknown>} [more] */
const pat = (id, pattern, more = {}) => guardrail(id, 'pattern', { pattern, ...more });

/** @type {import('../../src/base/process.mjs').Run} */
const noProgram = async (argv) => { throw new Error(`the pattern engine started ${argv[0]}`); };

test('pattern: secret-shaped matches and messages are redacted', async () => {
  const root = writeTree(engineTemp(), { 'cfg.ts': `const t = "${'ghp_' + 'Z'.repeat(36)}";\n` });
  const res = await check.check(engineContext({ root, guardrails: [pat('S2-NO-TOKEN', 'gh[p]_[A-Za-z0-9]+')], run: noProgram }));
  assert.equal(res.findings.length, 1);
  assert.match(res.findings[0].subject, /^<redacted [0-9a-f]{12}>$/);
  assert.equal(res.findings[0].message, 'matches <redacted>');
  assert.equal(res.findings[0].line, 1);
  const own = await check.check(engineContext({ root, guardrails: [pat('S2-NO-TOKEN', 'gh[p]_[A-Za-z0-9]+', { message: `never commit ${'ghp_' + 'Q'.repeat(36)}` })], run: noProgram }));
  assert.equal(own.findings[0].message, '<redacted>');
});

test('pattern: subject is the matched text, line is where it starts; require_absent silences a file; scope and exclude apply', async () => {
  const root = writeTree(engineTemp(), {
    'src/a.ts': 'ok\nimport x from "vendor";\n',
    'src/b.ts': 'import   x\n  from "vendor";\n// allowed: vendor\n',
    'src/gen/c.ts': 'import x from "vendor";\n',
    'lib/d.ts': 'import x from "vendor";\n',
  });
  const g = pat('S2-NO-VENDOR', 'import\\s+x\\s+from "vendor"', { require_absent: 'allowed: vendor' });
  const ctx = engineContext({ root, guardrails: [{ ...g, scope: ['src/**'], exclude: ['src/gen/**'] }], run: noProgram });
  const res = await check.check(ctx);
  assert.deepEqual(res, { findings: [{ guardrail: 'S2-NO-VENDOR', path: 'src/a.ts', line: 2, subject: 'import x from "vendor"', message: 'matches import x from "vendor"' }], version: 'builtin', unknown: [] });
  const generated = await check.check(engineContext({ root, guardrails: [pat('S2-ANY-VENDOR', 'from "vendor"')], policy: { generated: ['lib/**'] }, run: noProgram }));
  assert.deepEqual(generated.findings.map((f) => f.path).sort(), ['src/a.ts', 'src/b.ts', 'src/gen/c.ts'], 'policy.generated is excluded');
  const spread = await check.check(engineContext({ root, guardrails: [{ ...pat('S2-SPREAD', 'import\\s+x\\s+from "vendor"'), scope: ['src/b.ts'] }], run: noProgram }));
  assert.deepEqual(spread.findings.map((f) => [f.line, f.subject]), [[1, 'import x from "vendor"']], 'white space in the match is one space in the subject');
});

test('pattern: invalid options are S2-ENGINE-FAILED', async () => {
  const root = writeTree(engineTemp(), { 'a.txt': 'x\n' });
  await assert.rejects(check.check(engineContext({ root, guardrails: [pat('S2-BAD-PATTERN', '(a+)+')], run: noProgram })), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && /nested quantifier/.test(e.message));
});

test('pattern: a guardrail that times out is unknown, with a notice; the others keep their results', async () => {
  const root = engineTemp('square2-pat-');
  writeFileSync(join(root, 'slow.txt'), `${'a'.repeat(48)}!\nzzz\n`);
  writeFileSync(join(root, 'ok.txt'), 'zzz here\n');
  const saved = { ...PATTERN_TIMEOUTS };
  PATTERN_TIMEOUTS.perFileMs = 300;
  try {
    const t0 = Date.now();
    const ctx = engineContext({ root, guardrails: [pat('S2-SLOW', '(?:a|aa)*c'), pat('S2-FAST', 'zzz')], run: noProgram });
    const res = await check.check(ctx);
    assert.ok(Date.now() - t0 < 5000, 'terminated, not waited out');
    assert.deepEqual(res.unknown, ['S2-SLOW']);
    assert.deepEqual(res.findings.map((f) => [f.guardrail, f.path]).sort(), [['S2-FAST', 'ok.txt'], ['S2-FAST', 'slow.txt']]);
    assert.equal(ctx.notices.length, 1);
    assert.match(ctx.notices[0], /^\[S2-PATTERN-TIMEOUT\] guardrail S2-SLOW: over 300 ms on slow\.txt; result unknown for this run — Instead: /);
  } finally {
    Object.assign(PATTERN_TIMEOUTS, saved);
  }
});

test('pattern: once a guardrail times out it reports nothing, not even its earlier matches', async () => {
  const root = engineTemp('square2-pat-');
  writeFileSync(join(root, 'a.txt'), 'zzz\n');
  writeFileSync(join(root, 'slow.txt'), `zzz\n${'a'.repeat(48)}!\n`);
  writeFileSync(join(root, 'b.txt'), 'zzz\naac\n');
  const saved = { ...PATTERN_TIMEOUTS };
  PATTERN_TIMEOUTS.perFileMs = 300;
  try {
    const res = await check.check(engineContext({ root, guardrails: [pat('S2-SLOW', '(?:a|aa)*c'), pat('S2-FAST', 'zzz')], run: noProgram }));
    assert.deepEqual(res.unknown, ['S2-SLOW']);
    assert.deepEqual(res.findings.map((f) => `${f.guardrail} ${f.path}`).sort(), ['S2-FAST a.txt', 'S2-FAST b.txt', 'S2-FAST slow.txt']);
    let n = 2000;
    for (;;) {
      const t = Date.now();
      /b*c/.test('b'.repeat(n));
      if (Date.now() - t >= 150 || n > 400_000) break;
      n = Math.ceil(n * 1.5);
    }
    PATTERN_TIMEOUTS.perFileMs = 1000;
    const many = engineTemp('square2-pat-many-');
    for (let i = 0; i < 8; i++) writeFileSync(join(many, `f${i}.txt`), 'b'.repeat(n));
    const pooled = await check.check(engineContext({ root: many, guardrails: [pat('S2-B', 'b*c')], run: noProgram }));
    assert.deepEqual(pooled.unknown, [], 'each guardrail and file has its own budget, no shared pool');
  } finally {
    Object.assign(PATTERN_TIMEOUTS, saved);
  }
});

test('pattern: every finding belongs to a given guardrail and names a listed file (property)', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.stringMatching(/^[abz\n ]{0,30}$/), { minLength: 1, maxLength: 4 }),
    fc.subarray(['S2-P-A', 'S2-P-B', 'S2-P-Z'], { minLength: 1 }),
    async (texts, ids) => {
      const root = engineTemp('square2-pat-prop-');
      const files = Object.fromEntries(texts.map((t, i) => [`f${i}.txt`, t]));
      writeTree(root, files);
      const all = { 'S2-P-A': pat('S2-P-A', 'a+'), 'S2-P-B': pat('S2-P-B', 'b'), 'S2-P-Z': pat('S2-P-Z', 'z z') };
      const res = await check.check(engineContext({ root, guardrails: ids.map((id) => all[/** @type {keyof typeof all} */ (id)]), run: noProgram }));
      for (const f of res.findings) {
        assert.ok(ids.includes(f.guardrail));
        assert.ok(Object.hasOwn(files, f.path));
        assert.ok(typeof f.line === 'number' && f.line >= 1);
      }
    },
  ), { numRuns: 20 });
});

test('pattern: with flags i and a require_absent anchored at the start of a line, CREATE OR REPLACE FUNCTION is reported with its line and subject, and a file with the header line is not', async () => {
  const root = writeTree(engineTemp(), {
    'db/001.sql': 'select 1;\ncreate or replace function f() returns int;\n',
    'db/002.sql': '-- supersedes: 001.sql\ncreate or replace function f() returns int;\n',
  });
  const g = { ...pat('S2-MIG-HEADER', 'CREATE OR REPLACE FUNCTION', { flags: 'i', require_absent: '^-- supersedes:' }), scope: ['db/**'] };
  const res = await check.check(engineContext({ root, guardrails: [g], run: noProgram }));
  assert.deepEqual(res.findings.map((f) => [f.path, f.line, f.subject]), [['db/001.sql', 2, 'create or replace function']]);
});
