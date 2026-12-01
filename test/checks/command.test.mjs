import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { check, commandArgv, parseCommandOutput } from '../../src/checks/engines/command.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail } from '../support/engine-context.mjs';

after(cleanupEngineTemps);

/** @param {string} script @param {string} [id] */
const commandGuardrail = (script, id = 'S2-X-Y') => guardrail(id, 'command', { argv: ['node', '-e', script] });

test('command: output parsing with and without line numbers', () => {
  const stdout = [
    '{"path":"a/b.ts","line":3,"subject":"x y"}',
    'noise line',
    'a/b.ts:4: old text protocol is ignored',
    '{"path":"c.txt","subject":"whole file"}',
    '{"path":"d.ts","line":0,"subject":"line 0 is dropped"}',
    '{"path":"","subject":"no path"}',
    '{"path":"e.ts","line":"7","subject":"string line is dropped"}',
    '[1,2]',
    '{"path":"f.ts" broken json',
    '  {"path":"g.ts","line":2,"subject":"indented"}  ',
  ].join('\n');
  assert.deepEqual(parseCommandOutput(stdout), [
    { path: 'a/b.ts', line: 3, subject: 'x y' },
    { path: 'c.txt', subject: 'whole file' },
    { path: 'd.ts', subject: 'line 0 is dropped' },
    { path: 'e.ts', subject: 'string line is dropped' },
    { path: 'g.ts', line: 2, subject: 'indented' },
  ]);
  const argv = commandArgv(guardrail('S2-X-Y', 'command', { argv: ['node', 'scripts/x.mjs', '{root}', '--repo={repo}'] }), '/t', '/r');
  assert.deepEqual(argv, [process.execPath, 'scripts/x.mjs', '/t', '--repo=/r']);
  assert.throws(() => commandArgv(guardrail('S2-X-Y', 'command', {}), '/t', '/r'), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
});

test('command: a non-zero exit without finding lines is S2-ENGINE-FAILED; finding lines with a non-zero exit are findings', async () => {
  const dir = engineTemp('square2-cmd-');
  /** @param {string} script */
  /** @type {string[][]} */
  const notices = [];
  const go = (script) => {
    const ctx = engineContext({ root: dir, guardrails: [commandGuardrail(script)], run });
    notices.push(ctx.notices);
    return check.check(ctx);
  };
  await assert.rejects(go('console.error("boom"); process.exit(3)'), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && /^\[S2-ENGINE-FAILED\] guardrail S2-X-Y: command exited 3 without finding lines — Instead: /.test(e.line));
  assert.deepEqual(notices.at(-1), ['guardrail S2-X-Y: boom']);
  await assert.rejects(go('for (const l of ["a","b","c","d"]) console.error(l); process.exit(1)'), (e) => e instanceof ToolError && /^\[S2-ENGINE-FAILED\] guardrail S2-X-Y: command exited 1 without finding lines — Instead: /.test(e.line));
  assert.deepEqual(notices.at(-1), ['guardrail S2-X-Y: a', 'guardrail S2-X-Y: b', 'guardrail S2-X-Y: c', 'guardrail S2-X-Y: d']);
  await assert.rejects(go('console.log("x.ts:2: bad thing"); process.exit(1)'), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED', 'lines that are not JSON do not count as findings');
  const ok = await go('console.log(JSON.stringify({ path: "x.ts", line: 2, subject: "bad thing" })); process.exit(1)');
  assert.deepEqual(ok, { findings: [{ guardrail: 'S2-X-Y', path: 'x.ts', line: 2, subject: 'bad thing', message: 'bad thing' }], version: 'command', unknown: [] });
});

test('command: the program runs in the repository root with SQUARE2_ROOT set to the checked tree; paths are relative to the tree; scope applies', async () => {
  const repo = engineTemp('square2-cmd-repo-');
  const tree = engineTemp('square2-cmd-tree-');
  const script = 'const p = require("node:path"); for (const f of ["src/a.ts", "docs/b.md"]) console.log(JSON.stringify({ path: p.join(process.env.SQUARE2_ROOT, f), subject: process.cwd() }))';
  const g = { ...commandGuardrail(script), scope: ['src/**'] };
  const res = await check.check(engineContext({ root: tree, repoRoot: repo, mode: 'fixture', guardrails: [g], run }));
  assert.deepEqual(res.findings, [{ guardrail: 'S2-X-Y', path: 'src/a.ts', subject: repo, message: repo }]);
});
