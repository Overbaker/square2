import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { matchAny } from '../../src/base/glob.mjs';
import { run } from '../../src/base/process.mjs';
import { DEFAULT_EXCLUDES, excludesOf, fixtureFiles, globRoots, nodeBin, relativeToRoot, resolveNodeBin, ruleSelector, start, toolVersion, walkFiles } from '../../src/checks/engine-util.mjs';
import { cleanupEngineTemps, engineModel, engineTemp } from '../support/engine-context.mjs';

after(cleanupEngineTemps);

test('globRoots and ruleSelector', () => {
  assert.deepEqual(globRoots(['apps/**', 'apps/web/src/**', 'libs/*.ts', 'python/**']), ['apps', 'libs', 'python']);
  assert.deepEqual(globRoots(['**/x.ts', 'apps/**']), ['.']);
  const select = ruleSelector({ scope: ['apps/**'], exclude: ['**/test/**'] }, ['apps/gen/**']);
  assert.equal(select('apps/a/x.ts'), true);
  assert.equal(select('apps/a/test/x.ts'), false);
  assert.equal(select('apps/gen/x.ts'), false);
  assert.equal(select('libs/x.ts'), false);
  assert.equal(ruleSelector({}, [])('a.ts'), false, 'no scope selects nothing');
});

test('ruleSelector is the scope minus the excludes (property)', () => {
  const seg = fc.constantFrom('a', 'b', 'src', 'gen');
  const path = fc.array(seg, { minLength: 1, maxLength: 4 }).map((s) => `${s.join('/')}.ts`);
  const glob = fc.oneof(fc.constant('**'), seg.map((s) => `${s}/**`), seg.map((s) => `**/${s}/**`), path);
  fc.assert(fc.property(path, fc.array(glob, { maxLength: 3 }), fc.array(glob, { maxLength: 3 }), fc.array(glob, { maxLength: 2 }), (p, scope, exclude, extra) => {
    assert.equal(ruleSelector({ scope, exclude }, extra)(p), matchAny(p, scope) && !matchAny(p, [...exclude, ...extra]));
  }));
});

test('excludesOf: defaults, then policy.generated, then the vendored copy', () => {
  assert.deepEqual(excludesOf(engineModel('/r')), [...DEFAULT_EXCLUDES]);
  assert.deepEqual(excludesOf(engineModel('/r', { generated: ['gen/**', 'src/**/*.gen.ts'], vendored_path: 'tools/square2' })), [...DEFAULT_EXCLUDES, 'gen/**', 'src/**/*.gen.ts', 'tools/square2/**']);
  assert.deepEqual(excludesOf(engineModel('/r', { vendored_path: null })), [...DEFAULT_EXCLUDES]);
  assert.deepEqual(DEFAULT_EXCLUDES, ['.git/**', 'node_modules/**', '**/node_modules/**', '.square2/**']);
  assert.equal(Object.isFrozen(DEFAULT_EXCLUDES), true);
});

test('relativeToRoot compares real paths and handles win32 drive paths', () => {
  const base = engineTemp('square2-real-path-');
  const real = join(base, 'real');
  mkdirSync(join(real, 'src'), { recursive: true });
  writeFileSync(join(real, 'src', 'a.ts'), '');
  symlinkSync(real, join(base, 'alias'));
  assert.equal(relativeToRoot(join(base, 'alias'), join(realpathSync(real), 'src', 'a.ts')), 'src/a.ts');
  assert.equal(relativeToRoot(real, join(base, 'alias', 'src', 'a.ts')), 'src/a.ts');
  assert.equal(relativeToRoot('C:\\work\\repo', 'C:\\work\\repo\\apps\\x.ts', 'win32'), 'apps/x.ts');
  assert.equal(relativeToRoot('C:\\work\\repo', 'apps\\x.ts', 'win32'), 'apps/x.ts');
  assert.equal(relativeToRoot('/r', 'apps/x.ts'), 'apps/x.ts');
});

test('resolveNodeBin reads the package bin field and runs it with the current node', () => {
  const dir = engineTemp('square2-bin-');
  mkdirSync(join(dir, 'node_modules', 'tool-a', 'bin'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'tool-a', 'package.json'), '{ "name": "tool-a", "bin": { "toola": "bin/cli.mjs", "other": "x.js" } }');
  writeFileSync(join(dir, 'node_modules', 'tool-a', 'bin', 'cli.mjs'), '');
  mkdirSync(join(dir, 'node_modules', '@s', 'tool-b'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', '@s', 'tool-b', 'package.json'), '{ "name": "@s/tool-b", "bin": "main.js" }');
  writeFileSync(join(dir, 'node_modules', '@s', 'tool-b', 'main.js'), '');
  assert.deepEqual(resolveNodeBin(dir, 'toola', 'tool-a'), [process.execPath, join(dir, 'node_modules', 'tool-a', 'bin', 'cli.mjs')]);
  assert.deepEqual(resolveNodeBin(dir, 'b', '@s/tool-b'), [process.execPath, join(dir, 'node_modules', '@s', 'tool-b', 'main.js')]);
  assert.throws(() => resolveNodeBin(dir, 'other', 'tool-a'), /not installed/);
  assert.throws(() => resolveNodeBin(dir, 'x', 'missing'), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && /Instead: install missing/.test(e.line));
  assert.deepEqual(nodeBin({ model: { root: dir } }, 'toola', 'tool-a'), [process.execPath, join(dir, 'node_modules', 'tool-a', 'bin', 'cli.mjs')]);
  assert.deepEqual(nodeBin({ model: { root: dir }, resolveBin: (n) => [`x-${n}`] }, 'toola', 'tool-a'), ['x-toola']);
});

test('start: a missing program is S2-ENGINE-MISSING; a stopped one or one that cannot start is S2-ENGINE-FAILED', async () => {
  const dir = engineTemp();
  await assert.rejects(start(run, ['square2-no-such-tool-xyz'], { cwd: dir }), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING' && e.message === 'cannot run square2-no-such-tool-xyz: not found');
  await assert.rejects(start(run, [process.execPath, '-e', 'setTimeout(() => {}, 5000)'], { cwd: dir, timeoutMs: 100 }), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED' && /stopped by SIGTERM/.test(e.message));
  await assert.rejects(start(async () => { throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }); }, ['x'], { cwd: dir }), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-FAILED');
  assert.deepEqual(await start(run, [process.execPath, '-e', 'process.stdout.write("hi"); process.exit(4)'], { cwd: dir }), { code: 4, stdout: 'hi', stderr: '' });
});

test('toolVersion: first line, cached for each runner and argv', async () => {
  let calls = 0;
  /** @type {import('../../src/base/process.mjs').Run} */
  const counting = async () => { calls++; return { code: 0, signal: null, stdout: 'tool 1.2.3\nmore\n', stderr: '' }; };
  assert.equal(await toolVersion(counting, ['t'], '/'), 'tool 1.2.3');
  assert.equal(await toolVersion(counting, ['t'], '/'), 'tool 1.2.3');
  assert.equal(calls, 1);
  /** @type {import('../../src/base/process.mjs').Run} */
  const empty = async () => ({ code: 0, signal: null, stdout: '', stderr: '' });
  assert.equal(await toolVersion(empty, ['t'], '/'), 'unknown');
  await assert.rejects(toolVersion(run, ['square2-no-such-tool-xyz'], '/'), (e) => e instanceof ToolError && e.code === 'S2-ENGINE-MISSING');
});

test('walkFiles skips .git, node_modules, broken and cyclic symlinks with warnings; fixtureFiles is the walk', async () => {
  const dir = engineTemp('square2-walk-');
  mkdirSync(join(dir, 'a', 'b'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
  mkdirSync(join(dir, '.git'), { recursive: true });
  writeFileSync(join(dir, 'a', 'b', 'x.ts'), '');
  writeFileSync(join(dir, 'node_modules', 'x', 'i.js'), '');
  writeFileSync(join(dir, '.git', 'HEAD'), '');
  symlinkSync(join(dir, 'missing'), join(dir, 'a', 'broken.ts'));
  symlinkSync(join(dir, 'a'), join(dir, 'a', 'b', 'loop'));
  /** @type {string[]} */
  const warnings = [];
  assert.deepEqual(walkFiles(dir, (w) => warnings.push(w)), ['a/b/x.ts']);
  assert.ok(warnings.some((w) => w.includes('broken symlink a/broken.ts')));
  assert.ok(warnings.some((w) => w.includes('symlink cycle at a/b/loop')));
  assert.deepEqual(await fixtureFiles(dir), ['a/b/x.ts']);
  assert.deepEqual(walkFiles(join(dir, 'absent')), []);
});
