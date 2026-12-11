import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { run } from '../../src/base/process.mjs';
import { ENGINE_CHECKS as CHECKS } from '../../src/checks/index.mjs';
import { cleanupEngineTemps, engineContext, engineTemp, guardrail, writeTree } from '../support/engine-context.mjs';
import { cannedRun, recordingRun } from '../support/engine-fakes.mjs';

after(cleanupEngineTemps);

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const ENV_TOOL = fileURLToPath(new URL('../support/engine-env-tool.mjs', import.meta.url));

/** A tree on which every engine finds something for both of its guardrails. */
const TREE = {
  'eslint.config.mjs': 'export default [];\n',
  '.oxlintrc.json': '{}\n',
  '.dependency-cruiser.json': '{ "forbidden": [] }\n',
  'src/a.ts': "import pg from 'pg';\nimport o from 'other';\nconsole.log(pg, o); debugger;\n// @ts-ignore\nexport const token = 'MARK';\n",
  'python/a.py': 'import requests  # noqa\n',
};

/**
 * Two guardrails for each engine: the first is given to the engine, the second is not.
 * @type {Record<string, [import('../../src/model/guardrails.mjs').Guardrail, import('../../src/model/guardrails.mjs').Guardrail]>}
 */
const PAIRS = {
  command: [
    guardrail('S2-CMD-ONE', 'command', { argv: ['node', '-e', 'for (const id of ["S2-CMD-ONE", "S2-CMD-TWO"]) console.log(JSON.stringify({ path: "src/a.ts", subject: id }))'] }),
    guardrail('S2-CMD-TWO', 'command', { argv: ['node', '-e', 'console.log(JSON.stringify({ path: "src/a.ts", subject: "two" }))'] }),
  ],
  depcruise: [guardrail('S2-DEP-NO-VENDOR', 'depcruise'), guardrail('S2-DEP-OTHER-RULE', 'depcruise')],
  eslint: [guardrail('S2-LINT-NO-CONSOLE', 'eslint', { rule: 'no-console' }), guardrail('S2-LINT-NO-DEBUGGER', 'eslint', { rule: 'no-debugger' })],
  oxlint: [guardrail('S2-OX-NO-CONSOLE', 'oxlint', { rule: 'no-console' }), guardrail('S2-OX-NO-DEBUGGER', 'oxlint', { rule: 'eslint/no-debugger' })],
  pattern: [guardrail('S2-PAT-MARK', 'pattern', { pattern: 'MARK' }), guardrail('S2-PAT-TOKEN', 'pattern', { pattern: 'token' })],
  ruff: [guardrail('S2-PY-ONE', 'ruff', { select: 'TID251' }), guardrail('S2-PY-TWO', 'ruff')],
  suppressions: [guardrail('S2-SUP-ONE', 'suppressions'), guardrail('S2-SUP-TWO', 'suppressions', {}, { require_reason: true })],
};

/** @param {string} name */
const repoTree = (name) => writeTree(engineTemp(`square2-contract-${name}-`), TREE);

test('the contract covers every check of the map', () => {
  assert.deepEqual(Object.keys(PAIRS).sort(), Object.keys(CHECKS).sort());
});

for (const name of Object.keys(PAIRS)) {
  const check = CHECKS[name];
  const [given, other] = PAIRS[name];

  test(`${name}: no finding for an id it was not given`, async () => {
    const root = repoTree(name);
    const both = await check.check(engineContext({ root, repoRoot: name === 'suppressions' ? REPO : root, guardrails: [given, other] }));
    assert.deepEqual([...new Set(both.findings.map((f) => f.guardrail))].sort(), [given.id, other.id].sort(), 'both fire when both are given');
    const one = await check.check(engineContext({ root, repoRoot: name === 'suppressions' ? REPO : root, guardrails: [given] }));
    assert.ok(one.findings.length > 0);
    assert.deepEqual([...new Set(one.findings.map((f) => f.guardrail))], [given.id]);
    assert.deepEqual(one.unknown, []);
    assert.equal(typeof one.version, 'string');
    for (const f of one.findings) {
      assert.equal(typeof f.path, 'string');
      assert.equal(typeof f.subject, 'string');
    }
  });
}

/** @type {Record<string, (root: string) => import('../../src/checks/index.mjs').CheckContext>} */
const MISSING = {
  command: (root) => engineContext({ root, guardrails: [guardrail('S2-CMD-X', 'command', { argv: ['square2-no-such-tool-xyz'] })], run }),
  depcruise: (root) => engineContext({ root, guardrails: [PAIRS.depcruise[0]], run, resolveBin: null }),
  eslint: (root) => engineContext({ root, guardrails: [PAIRS.eslint[0]], run, resolveBin: null }),
  oxlint: (root) => engineContext({ root, guardrails: [PAIRS.oxlint[0]], run, resolveBin: null }),
  ruff: (root) => engineContext({ root, guardrails: [PAIRS.ruff[0]], policy: { engines: { ruff: { command: ['square2-no-such-ruff'] } } }, run }),
  suppressions: (root) => engineContext({ root, guardrails: [PAIRS.suppressions[0]], run }),
};

for (const name of Object.keys(MISSING)) {
  test(`${name}: a missing tool is S2-ENGINE-MISSING`, async () => {
    const root = repoTree(name);
    const saved = process.env.SQUARE2_TYPESCRIPT;
    process.env.SQUARE2_TYPESCRIPT = '';
    try {
      await assert.rejects(CHECKS[name].check(MISSING[name](root)), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && e.instead !== '');
    } finally {
      if (saved === undefined) delete process.env.SQUARE2_TYPESCRIPT;
      else process.env.SQUARE2_TYPESCRIPT = saved;
    }
  });
}

test('pattern: needs no tool and starts no program', async () => {
  const rec = recordingRun(async () => { throw new Error('no program may start'); });
  const res = await CHECKS.pattern.check(engineContext({ root: repoTree('pattern'), guardrails: PAIRS.pattern, run: rec.run }));
  assert.ok(res.findings.length > 0);
  assert.equal(rec.calls.length, 0);
});

for (const name of ['command', 'depcruise', 'eslint', 'oxlint', 'ruff', 'suppressions']) {
  test(`${name}: output that cannot be read is S2-ENGINE-FAILED`, async () => {
    const root = repoTree(name);
    for (const stdout of ['', 'not json', '{"half": ']) {
      const ctx = engineContext({ root, repoRoot: name === 'suppressions' ? REPO : root, guardrails: [PAIRS[name][0]], run: cannedRun({ code: name === 'command' ? 2 : 0, stdout }) });
      await assert.rejects(CHECKS[name].check(ctx), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && e.instead !== '', `${name} ${JSON.stringify(stdout)}`);
    }
  });
}

/** @type {Record<string, (root: string, run: import('../../src/base/process.mjs').Run) => import('../../src/checks/index.mjs').CheckContext>} */
const ENV = {
  command: (root, r) => engineContext({ root, guardrails: [guardrail('S2-CMD-ENV', 'command', { argv: ['node', ENV_TOOL, 'command'] })], run: r }),
  depcruise: (root, r) => engineContext({ root, guardrails: [PAIRS.depcruise[0]], run: r, resolveBin: (name) => [process.execPath, ENV_TOOL, name] }),
  eslint: (root, r) => engineContext({ root, guardrails: [PAIRS.eslint[0]], run: r, resolveBin: (name) => [process.execPath, ENV_TOOL, name] }),
  oxlint: (root, r) => engineContext({ root, guardrails: [PAIRS.oxlint[0]], run: r, resolveBin: (name) => [process.execPath, ENV_TOOL, name] }),
  ruff: (root, r) => engineContext({ root, guardrails: [PAIRS.ruff[0]], policy: { engines: { ruff: { command: [process.execPath, ENV_TOOL, 'ruff'] } } }, run: r }),
};

for (const name of Object.keys(ENV)) {
  test(`${name}: the started program sees the environment of ctx.run, without credentials`, async () => {
    const root = repoTree(name);
    const saved = { GITHUB_TOKEN: process.env.GITHUB_TOKEN, SQ2_SECRET_THING: process.env.SQ2_SECRET_THING, UV_CACHE_DIR: process.env.UV_CACHE_DIR };
    Object.assign(process.env, { GITHUB_TOKEN: 'secret-value', SQ2_SECRET_THING: 'x', UV_CACHE_DIR: '/tmp/uv' });
    try {
      const rec = recordingRun(run);
      const res = await CHECKS[name].check(ENV[name](root, rec.run));
      assert.ok(rec.calls.length > 0, 'every program starts through ctx.run');
      assert.ok(rec.calls.every((c) => !('env' in c.opts)), 'an engine never passes a whole environment');
      assert.ok(res.findings.length > 0);
      for (const f of res.findings) {
        const keys = f.subject.replace(/^TID251 /, '').split(' ');
        assert.ok(keys.includes('PATH') && keys.includes('UV_CACHE_DIR'), f.subject);
        assert.ok(!keys.includes('GITHUB_TOKEN') && !keys.includes('SQ2_SECRET_THING'), f.subject);
        if (name === 'command') assert.ok(keys.includes('SQUARE2_ROOT'));
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
}

test('suppressions: the lexer program starts through ctx.run', async () => {
  const rec = recordingRun(run);
  await CHECKS.suppressions.check(engineContext({ root: repoTree('suppressions'), repoRoot: REPO, guardrails: [PAIRS.suppressions[0]], run: rec.run }));
  assert.equal(rec.calls.length, 1);
  assert.equal(rec.calls[0].argv[0], process.execPath);
});

test('no file of the checks layer starts a program itself', () => {
  /** @param {string} dir @returns {string[]} */
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.mjs') ? [join(dir, e.name)] : []));
  const files = walk(join(REPO, 'src', 'checks'));
  assert.ok(files.length >= 8);
  for (const f of files) assert.doesNotMatch(readFileSync(f, 'utf8'), /child_process|\bspawn(?:Sync)?\(|\bexecFile(?:Sync)?\(|\bexecSync\(/, f);
});
