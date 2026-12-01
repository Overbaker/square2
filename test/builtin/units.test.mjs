import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { fingerprint } from '../../src/base/fingerprint.mjs';
import { check as units, discoverMembers, TOOL_TIMEOUT_MS } from '../../src/checks/builtin/units.mjs';
import { archRepo, checkContext, cleanup, failingRun, missingAny, spawnError, toolRun, unit } from '../support/repo-fixture.mjs';

after(cleanup);

const NEEDS_ALL = missingAny('pnpm', 'uv', 'tsc');

/**
 * @param {import('../../src/checks/index.mjs').RawFinding[]} findings
 * @param {string} [id]
 * @returns {string[]} `[ID] path[:line] message`, sorted
 */
function lines(findings, id) {
  return findings
    .filter((f) => id === undefined || f.guardrail === id)
    .map((f) => `[${f.guardrail}] ${f.path}${f.line ? `:${f.line}` : ''} ${f.message}`)
    .sort();
}

/**
 * @param {string} code
 * @param {RegExp} [message]
 * @returns {(e: unknown) => boolean}
 */
function toolError(code, message) {
  return (e) => {
    assert.ok(e instanceof ToolError, String(e));
    assert.equal(e.code, code);
    assert.notEqual(e.instead, '');
    if (message) assert.match(e.message, message);
    return true;
  };
}

/**
 * Deterministic pseudo-random numbers (mulberry32).
 * @param {number} seed
 * @returns {() => number} in [0, 1)
 */
function prng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('the base fixture is completely classified and passes', { skip: NEEDS_ALL }, async () => {
  const repo = archRepo();
  const res = await units.check(await checkContext(repo));
  assert.deepEqual(res.findings, []);
  assert.deepEqual(res.unknown, []);
  assert.equal(typeof res.version, 'string');
  assert.equal(repo.git(['status', '--porcelain', '--untracked-files=all', '--ignored']), '', 'the tools wrote nothing into the tree');
  repo.editArch((a) => { a.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').member_of.push('tools'); });
  const after = await units.check(await checkContext(repo));
  assert.deepEqual(lines(after.findings), ['[ARCH-UNIT] packages/pkg-a is unit unit-pkg-a, which lists "tools" in member_of, but tools/* does not include it']);
});

test('scenario: Undeclared member', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => { m.files['packages/newpkg/package.json'] = '{"name":"newpkg"}\n'; });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }));
  assert.equal(findings.length, 1, lines(findings).join('\n'));
  const [f] = findings;
  assert.equal(f?.guardrail, 'ARCH-UNIT');
  assert.equal(f?.path, 'packages/newpkg');
  assert.equal(f?.message, 'is a member of pnpm . without a unit');
  assert.equal(f?.instead, 'add a unit entry to .square2/architecture.json');
});

test('P3: classification is total; every pnpm member maps to exactly one unit, as pnpm itself decides', { skip: missingAny('pnpm', 'uv') }, async () => {
  const rand = prng(3);
  const globSets = [['packages/*'], ['packages/*', 'packages/**'], ['packages/**', '!packages/pkg-a/**']];
  for (let round = 0; round < 6; round++) {
    const names = [...new Set(Array.from({ length: 1 + Math.floor(rand() * 3) }, () => `p${Math.floor(rand() * 1000)}`))];
    const declared = names.filter(() => rand() < 0.5);
    const globs = /** @type {string[]} */ (globSets[round % globSets.length]);
    const repo = archRepo((m) => {
      for (const n of names) m.files[`packages/${n}/package.json`] = `{"name":"${n}"}\n`;
      m.files['packages/.hidden/package.json'] = '{"name":"hidden"}\n';
      m.files['pnpm-workspace.yaml'] = round % 2 === 0 ? `packages: [${globs.map((g) => `"${g}"`).join(', ')}]\n` : `packages:\n${globs.map((g) => `  - '${g}'`).join('\n')}\n`;
      if (globs.includes('!packages/pkg-a/**')) {
        m.architecture.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').member_of = ['tsc'];
        m.files['packages/pkg-a/sub/package.json'] = '{"name":"sub"}\n';
      }
      for (const n of declared) m.architecture.units.push(unit(`unit-${n}`, `packages/${n}`, { member_of: ['pnpm'] }));
    });
    const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }));
    const named = findings.filter((f) => f.guardrail === 'ARCH-UNIT').map((f) => f.path);
    assert.deepEqual([...named].sort(), names.filter((n) => !declared.includes(n)).map((n) => `packages/${n}`).sort(), `round ${round} ${globs.join(' ')}`);
    assert.equal(new Set(named).size, named.length, `round ${round}: a member was reported twice`);
  }
});

test('uv is asked for its members: a bracket glob selects exactly; a member path with a line break fails closed', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => {
    m.files['pyproject.toml'] = m.files['pyproject.toml']?.replace('members = ["pylibs/*"]', 'members = ["pylibs/[ab]*", "pylibs/lib-b"]') ?? '';
    m.files['pylibs/alpha/pyproject.toml'] = '[project]\nname = "alpha"\nversion = "0"\n';
    m.files['pylibs/gamma/pyproject.toml'] = '[project]\nname = "gamma"\nversion = "0"\n';
  });
  const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'] });
  const uv = /** @type {any} */ (ctx.model.architecture).workspaces.find((/** @type {any} */ w) => w.id === 'uv');
  assert.deepEqual((await discoverMembers(ctx, uv, await ctx.files())).paths, ['pylibs/alpha', 'pylibs/lib-b']);
  assert.deepEqual((await units.check(ctx)).findings.map((f) => f.path), ['pylibs/alpha']);
  mkdirSync(join(repo.root, 'pylibs', 'bad\nname'));
  writeFileSync(join(repo.root, 'pylibs', 'bad\nname', 'pyproject.toml'), '[project]\nname = "bad"\nversion = "0"\n');
  repo.put('pyproject.toml', (repo.model.files['pyproject.toml'] ?? '').replace('"pylibs/lib-b"', '"pylibs/lib-b", "pylibs/bad*"'));
  repo.git(['add', '-A']);
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] })), toolError('S2-TOOL', /which is no member directory with a listed pyproject\.toml \(a path with a line break cannot be represented\)/));
});

test('the directories reader, and a pnpm workspace that pnpm cannot read', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => { m.files['tools/other/x.mjs'] = 'export {};\n'; });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }));
  assert.deepEqual(lines(findings), ['[ARCH-UNIT] tools/other is a member of directories tools/* without a unit']);
  repo.put('pnpm-workspace.yaml', 'packages: [\n');
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] })), toolError('S2-TOOL', /^cannot list the pnpm workspace in \.: pnpm ls -r --depth -1 --json exited/));
});

test('TypeScript solutions: tsc reads them; references must name a project tsconfig.json; any solution may build a unit', { skip: missingAny('tsc') }, async () => {
  const repo = archRepo();
  const tsconfigFindings = async () => lines((await units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'] }))).findings);
  repo.put('tsconfig.json', '{ "files": [], "references": [{ "path": "packages/pkg-a/package.json" }] }\n');
  let found = await tsconfigFindings();
  assert.ok(found.includes('[ARCH-TSCONFIG] tsconfig.json references packages/pkg-a/package.json, which is not a listed project tsconfig.json'), found.join('\n'));
  repo.put('tsconfig.json', '{ "files": [], "references": [{ "path": "packages/pkg-a/nonexistent.json" }] }\n');
  found = await tsconfigFindings();
  assert.ok(found.some((l) => l.startsWith('[ARCH-TSCONFIG] tsconfig.json cannot list the solution graph: tsc -b --dry --verbose --pretty false --locale en tsconfig.json exited ') && !l.includes('nonexistent.json')), found.join('\n'));
  const told = await checkContext(repo, { ids: ['ARCH-TSCONFIG'] });
  await units.check(told);
  assert.ok(told.notices.some((n) => n.startsWith('tsc -b --dry --verbose --pretty false --locale en tsconfig.json: ') && n.includes("'./packages/pkg-a/nonexistent.json'")), told.notices.join('\n'));
  assert.ok(!told.notices.some((n) => n.includes(repo.root)), told.notices.join('\n'));
  repo.put('tsconfig.json', '{ "files": ["solution.ts"], "references": [] }\n');
  repo.put('solution.ts', 'export {};\n');
  repo.put('tsconfig.tools.json', '{ "files": [], "references": [{ "path": "tools/app" }] }\n');
  repo.put('tools/app/tsconfig.json', '{ "compilerOptions": { "composite": true, "allowJs": true, "checkJs": false, "outDir": "build" }, "include": ["*.mjs"] }\n');
  repo.editArch((a) => {
    a.workspaces.push({ id: 'tsc-tools', kind: 'tsconfig', file: 'tsconfig.tools.json', why: 'a second solution', decided_by: a.workspaces[0].decided_by });
    a.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').member_of = ['pnpm'];
    a.units.find((/** @type {any} */ u) => u.id === 'unit-app').member_of = ['tools', 'tsc-tools'];
  });
  assert.deepEqual(await tsconfigFindings(), ['[ARCH-TSCONFIG] packages/pkg-a holds tsconfig.json, but no declared TypeScript solution builds it'], 'tools/app is built by its own solution; pkg-a by none');
  repo.editArch((a) => {
    a.workspaces.find((/** @type {any} */ w) => w.id === 'tsc').file = 'packages/pkg-a/tsconfig.json';
    a.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').member_of.push('tsc');
  });
  assert.deepEqual(await tsconfigFindings(), [], 'a unit can itself be the declared solution');
});

test('export keys equal the entrypoints (targets are not resolved)', async () => {
  const repo = archRepo((m) => {
    m.architecture.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').entrypoints['./missing'] = 'zone-pkg-a-entry';
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', './extra': './dist/extra.js' } })}\n`;
  });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }));
  assert.deepEqual(lines(findings), [
    '[ARCH-EXPORTS] packages/pkg-a/package.json does not export ./missing, an entrypoint of unit unit-pkg-a',
    '[ARCH-EXPORTS] packages/pkg-a/package.json exports ./extra, which is not an entrypoint of unit unit-pkg-a',
  ]);
});

test('scenario: Extra export key', async () => {
  const repo = archRepo((m) => {
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', './internal': './dist/internal.js' } })}\n`;
  });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }));
  assert.equal(findings.length, 1);
  assert.deepEqual(findings[0], {
    guardrail: 'ARCH-EXPORTS',
    path: 'packages/pkg-a/package.json',
    subject: 'export ./internal is not an entrypoint of unit unit-pkg-a',
    message: 'exports ./internal, which is not an entrypoint of unit unit-pkg-a',
    instead: 'add "./internal" to the entrypoints of unit unit-pkg-a in .square2/architecture.json, or remove the export',
  });
});

test('C16: an empty exports map exports nothing', async () => {
  const repo = archRepo((m) => {
    delete m.architecture.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').entrypoints;
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: {} })}\n`;
  });
  assert.deepEqual((await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }))).findings, []);
  repo.editArch((a) => { a.units.find((/** @type {any} */ u) => u.id === 'unit-pkg-a').entrypoints = { '.': 'zone-pkg-a-entry' }; });
  assert.deepEqual(lines((await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }))).findings), ['[ARCH-EXPORTS] packages/pkg-a/package.json does not export ., an entrypoint of unit unit-pkg-a']);
});

/**
 * A uv workspace in the directory py, whose root project is a package.
 * @param {'aggregator' | 'unit'} root
 * @param {boolean} declared whether py is a declared unit
 */
function uvInSubdirectory(root, declared) {
  return archRepo((m) => {
    delete m.files['pyproject.toml'];
    delete m.files['pylibs/lib-b/pyproject.toml'];
    m.files['py/pyproject.toml'] = '[project]\nname = "py-root"\nversion = "0"\n\n[tool.uv.workspace]\nmembers = ["libs/*"]\n';
    m.files['py/libs/lib-b/pyproject.toml'] = '[project]\nname = "lib-b"\nversion = "0"\n';
    const arch = m.architecture;
    const uv = arch.workspaces.find((/** @type {any} */ w) => w.id === 'uv');
    uv.dir = 'py';
    uv.root = root;
    arch.units.find((/** @type {any} */ u) => u.id === 'unit-lib-b').path = 'py/libs/lib-b';
    if (declared) arch.units.push(unit('unit-py', 'py', { kind: 'python-package', language: 'py', member_of: ['uv'] }));
  });
}

test('scenario: Buildable workspace root', { skip: missingAny('pnpm', 'uv') }, async () => {
  const undeclared = await units.check(await checkContext(uvInSubdirectory('unit', false), { ids: ['ARCH-UNIT'] }));
  assert.deepEqual(undeclared.findings.map((f) => [f.guardrail, f.path, f.subject]), [['ARCH-UNIT', 'py', 'member of workspace uv without a unit']]);
  assert.deepEqual((await units.check(await checkContext(uvInSubdirectory('unit', true), { ids: ['ARCH-UNIT'] }))).findings, []);
  assert.deepEqual((await units.check(await checkContext(uvInSubdirectory('aggregator', false), { ids: ['ARCH-UNIT'] }))).findings, [], 'an aggregator root is no member');
  const extra = await units.check(await checkContext(uvInSubdirectory('aggregator', true), { ids: ['ARCH-UNIT'] }));
  assert.deepEqual(extra.findings.map((f) => [f.path, f.subject]), [['py', 'unit unit-py is not a member of workspace uv']]);
});

test('a pnpm workspace at the root of the repository whose root is a unit is a finding at .', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo((m) => { m.architecture.workspaces.find((/** @type {any} */ w) => w.id === 'pnpm').root = 'unit'; });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-UNIT'] }));
  assert.deepEqual(findings.map((f) => [f.path, f.subject]), [['.', 'member of workspace pnpm without a unit']]);
});

test('each id runs only what it needs, and no finding comes for an id that was not given', { skip: NEEDS_ALL }, async () => {
  const repo = archRepo((m) => {
    m.files['packages/newpkg/package.json'] = '{"name":"newpkg"}\n';
    m.files['tools/app/tsconfig.json'] = '{ "compilerOptions": { "composite": true, "allowJs": true, "outDir": "build" }, "include": ["*.mjs"] }\n';
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', './extra': './dist/extra.js' } })}\n`;
  });
  const all = await checkContext(repo);
  assert.deepEqual([...new Set((await units.check(all)).findings.map((f) => f.guardrail))].sort(), ['ARCH-EXPORTS', 'ARCH-TSCONFIG', 'ARCH-UNIT']);
  /** @type {Array<[string[], string[]]>} */
  const cases = [
    [['ARCH-EXPORTS'], []],
    [['ARCH-UNIT'], ['pnpm', 'uv']],
    [['ARCH-TSCONFIG'], ['tsc']],
    [['ARCH-GENERATED'], []],
    [[], []],
  ];
  for (const [ids, programs] of cases) {
    const ctx = await checkContext(repo, { ids });
    const res = await units.check(ctx);
    assert.deepEqual([...new Set(res.findings.map((f) => f.guardrail))].sort(), ids.filter((id) => id !== 'ARCH-GENERATED'), ids.join(','));
    assert.deepEqual([...new Set(ctx.calls.map((c) => /** @type {string} */ (c.argv[0]).split('/').pop()))].sort(), programs, ids.join(','));
  }
});

test('a missing, failing, stopped or unreadable pnpm, uv or tsc is S2-TOOL', { skip: NEEDS_ALL }, async () => {
  const repo = archRepo();
  /** @type {Array<[string, string, Error | import('../../src/base/process.mjs').RunResult, RegExp]>} */
  const cases = [
    ['ARCH-UNIT', 'pnpm', spawnError(), /^cannot run pnpm ls -r --depth -1 --json: pnpm is not installed$/],
    ['ARCH-UNIT', 'pnpm', { code: 1, signal: null, stdout: '', stderr: 'ERR_PNPM_BROKEN something broke\n' }, /exited 1$/],
    ['ARCH-UNIT', 'pnpm', { code: null, signal: 'SIGTERM', stdout: '', stderr: '' }, /was stopped by SIGTERM \(the time limit is 120 s\)$/],
    ['ARCH-UNIT', 'pnpm', { code: 0, signal: null, stdout: 'not json', stderr: '' }, /^pnpm printed no JSON list of projects/],
    ['ARCH-UNIT', 'pnpm', spawnError('EACCES'), /could not run/],
    ['ARCH-UNIT', 'uv', spawnError(), /^cannot run uv workspace list --paths: uv is not installed$/],
    ['ARCH-UNIT', 'uv', { code: 2, signal: null, stdout: '', stderr: 'error: no workspace\n' }, /^cannot list the uv workspace in \.: uv workspace list --paths exited 2$/],
    ['ARCH-UNIT', 'uv', { code: 0, signal: null, stdout: '/nowhere/else\n', stderr: '' }, /^uv reported "\/nowhere\/else"/],
    ['ARCH-TSCONFIG', 'tsc', spawnError(), /tsc is not installed$/],
    ['ARCH-TSCONFIG', 'tsc', { code: null, signal: 'SIGKILL', stdout: '', stderr: '' }, /was stopped by SIGKILL/],
    ['ARCH-TSCONFIG', 'tsc', { code: 0, signal: null, stdout: 'nothing useful\n', stderr: '' }, /^tsc printed no project list containing the solution tsconfig\.json$/],
  ];
  for (const [id, tool, outcome, message] of cases) {
    /** @type {import('../support/repo-fixture.mjs').Call[]} */
    const calls = [];
    const ctx = await checkContext(repo, { ids: [id], run: failingRun(tool, outcome, calls) });
    await assert.rejects(units.check(ctx), toolError('S2-TOOL', message), `${tool} ${JSON.stringify(outcome)}`);
    assert.ok(calls.some((c) => c.argv[0]?.endsWith(tool)), `${tool} was started`);
  }
  for (const [tool, outcome, notices] of /** @type {Array<[string, import('../../src/base/process.mjs').RunResult, string[]]>} */ ([
    ['pnpm', { code: 1, signal: null, stdout: '', stderr: 'ERR_PNPM_BROKEN something broke\n' }, ['pnpm ls -r --depth -1 --json: ERR_PNPM_BROKEN something broke']],
    ['uv', { code: 2, signal: null, stdout: '', stderr: 'error: no workspace\n' }, ['uv workspace list --paths: error: no workspace']],
  ])) {
    const told = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun(tool, outcome, []) });
    await assert.rejects(units.check(told), toolError('S2-TOOL'));
    assert.deepEqual(told.notices, notices);
  }
  /** @type {import('../support/repo-fixture.mjs').Call[]} */
  const both = [];
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('uv', spawnError(), both) })), toolError('S2-TOOL'));
  assert.deepEqual(both.filter((c) => c.argv[0]?.endsWith('uv')).map((c) => c.argv[0]), ['uv', join(/** @type {string} */ (process.env.HOME), '.local', 'bin', 'uv')], 'uv from PATH first, then ~/.local/bin/uv');
  /** @type {import('../support/repo-fixture.mjs').Call[]} */
  const tsc = [];
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: failingRun('tsc', spawnError(), tsc) })), toolError('S2-TOOL'));
  assert.deepEqual(tsc.map((c) => c.argv[0]), [join(repo.root, 'node_modules', '.bin', 'tsc'), 'tsc'], 'tsc of the tree first, then from PATH');
});

test('every program gets the time limit of 120 s and starts in its workspace directory', { skip: NEEDS_ALL }, async () => {
  const repo = archRepo();
  /** @type {Array<{ argv: string[], cwd: string, timeoutMs: number | undefined }>} */
  const seen = [];
  const real = toolRun([]);
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = (argv, opts) => {
    seen.push({ argv, cwd: opts.cwd, timeoutMs: opts.timeoutMs });
    return real(argv, opts);
  };
  assert.deepEqual((await units.check(await checkContext(repo, { run }))).findings, []);
  assert.equal(TOOL_TIMEOUT_MS, 120_000);
  assert.ok(seen.length >= 3);
  for (const s of seen) {
    assert.equal(s.timeoutMs, 120_000, s.argv.join(' '));
    assert.equal(s.cwd, join(repo.root, '.'));
  }
  const tsc = seen.find((s) => s.argv[0]?.endsWith('tsc'));
  assert.deepEqual(tsc?.argv.slice(1), ['-b', '--dry', '--verbose', '--pretty', 'false', '--locale', 'en', 'tsconfig.json']);
});

test('without .square2/architecture.json a given id is S2-MODEL; with no id given nothing is needed', async () => {
  const repo = archRepo();
  const ctx = await checkContext(repo, { ids: ['ARCH-UNIT', 'ARCH-EXPORTS'], model: (m) => ({ ...m, architecture: null }) });
  await assert.rejects(units.check(ctx), (e) => {
    assert.ok(e instanceof ToolError);
    assert.equal(e.code, 'S2-MODEL');
    assert.equal(e.message, '.square2/architecture.json is missing, and guardrail ARCH-EXPORTS needs it');
    return true;
  });
  const none = await checkContext(repo, { ids: ['ARCH-GENERATED'], model: (m) => ({ ...m, architecture: null }) });
  assert.deepEqual((await units.check(none)).findings, []);
});

/**
 * A tree with one problem of every kind of the units check.
 * @param {boolean} unrelated add an unrelated unit
 */
function everyProblem(unrelated) {
  return archRepo((m) => {
    const arch = m.architecture;
    const decided = arch.workspaces[0].decided_by;
    /** @param {string} id */
    const u = (id) => arch.units.find((/** @type {any} */ x) => x.id === id);
    m.files['packages/newpkg/package.json'] = '{"name":"newpkg"}\n';
    m.files['tools/app/tsconfig.json'] = '{ "compilerOptions": { "composite": true, "allowJs": true, "outDir": "build" }, "include": ["*.mjs"] }\n';
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', './extra': './dist/extra.js' } })}\n`;
    m.files['lib/pkg-c/package.json'] = '{\n';
    m.files['tsconfig.bad.json'] = '{ "files": [], "references": [{ "path": "packages/pkg-a/package.json" }] }\n';
    m.files['tsconfig.broken.json'] = '{ "files": [], "references": [{ "path": "packages/pkg-a/nonexistent.json" }] }\n';
    arch.workspaces.push({ id: 'tsc-bad', kind: 'tsconfig', file: 'tsconfig.bad.json', why: 'a solution with a wrong reference', decided_by: decided });
    arch.workspaces.push({ id: 'tsc-broken', kind: 'tsconfig', file: 'tsconfig.broken.json', why: 'a solution tsc cannot read', decided_by: decided });
    arch.units.push(unit('unit-ghost', 'ghost'));
    arch.units.push(unit('unit-pkg-c', 'lib/pkg-c'));
    u('unit-lib-b').member_of = [];
    u('unit-pkg-a').member_of.push('tools');
    u('unit-pkg-a').entrypoints['./missing'] = 'zone-pkg-a-entry';
    u('unit-app').entrypoints = { '.': 'zone-app-run' };
    arch.zones.push({ id: 'zone-app-run', unit: 'unit-app', role: 'entry', paths: ['tools/app/run.mjs'], why: 'its entry', decided_by: decided });
    if (unrelated) {
      m.files['tools/zzz/main.mjs'] = 'export {};\n';
      arch.units.push(unit('unit-zzz', 'tools/zzz', { kind: 'tool', member_of: ['tools'] }));
    }
  });
}

test('the subject of every kind of finding is pinned and stays when an unrelated unit is added', { skip: NEEDS_ALL }, async () => {
  /** @param {boolean} unrelated */
  const triples = async (unrelated) => {
    const { findings } = await units.check(await checkContext(everyProblem(unrelated)));
    return findings.map((f) => `${f.guardrail} | ${f.path} | ${f.subject}`).sort();
  };
  const expected = [
    'ARCH-EXPORTS | packages/pkg-a/package.json | entrypoint ./missing of unit unit-pkg-a is not exported',
    'ARCH-EXPORTS | packages/pkg-a/package.json | export ./extra is not an entrypoint of unit unit-pkg-a',
    'ARCH-EXPORTS | lib/pkg-c/package.json | package.json of unit unit-pkg-c is not valid JSON',
    'ARCH-EXPORTS | tools/app | unit unit-app declares entrypoints without a package.json',
    'ARCH-TSCONFIG | tools/app | unit unit-app holds a tsconfig.json that no solution builds',
    'ARCH-TSCONFIG | tsconfig.bad.json | reference packages/pkg-a/package.json of workspace tsc-bad is no project tsconfig.json',
    'ARCH-TSCONFIG | tsconfig.broken.json | solution graph of workspace tsc-broken cannot be listed',
    'ARCH-UNIT | ghost | unit unit-ghost holds no file',
    'ARCH-UNIT | packages/newpkg | member of workspace pnpm without a unit',
    'ARCH-UNIT | packages/pkg-a | unit unit-pkg-a is not a member of workspace tools',
    'ARCH-UNIT | pylibs/lib-b | unit unit-lib-b does not list workspace uv',
  ].sort();
  const before = await triples(false);
  assert.deepEqual(before, expected);
  assert.equal(new Set(before).size, before.length, 'two problems at one path have different subjects');
  assert.deepEqual(await triples(true), before);
  for (const t of before) {
    const [guardrail, path, subject] = /** @type {[string, string, string]} */ (t.split(' | '));
    assert.doesNotMatch(subject, /\d+ (?:files?|items?|members?)|\[|,/, t);
    assert.equal(typeof fingerprint(guardrail, path, subject), 'string');
  }
});
