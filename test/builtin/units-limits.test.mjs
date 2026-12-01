import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { check as units } from '../../src/checks/builtin/units.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { archRepo, checkContext, cleanup, failingRun, missing, missingAny } from '../support/repo-fixture.mjs';

after(cleanup);

/**
 * @param {RegExp} message
 * @returns {(e: unknown) => boolean}
 */
function toolError(message) {
  return (e) => {
    assert.ok(e instanceof ToolError, String(e));
    assert.equal(e.code, 'S2-TOOL');
    assert.notEqual(e.instead, '');
    assert.match(e.message, message);
    return true;
  };
}

/** A tree whose solution references a tracked project directory with a line break in its name. */
function lineBreakProject() {
  const repo = archRepo((m) => {
    m.files['tsconfig.json'] = `${JSON.stringify({ files: [], references: [{ path: 'packages/pkg-a' }, { path: 'packages/a\nb' }] })}\n`;
  });
  mkdirSync(join(repo.root, 'packages', 'a\nb'));
  writeFileSync(join(repo.root, 'packages', 'a\nb', 'tsconfig.json'), '{ "compilerOptions": { "composite": true }, "files": [] }\n');
  repo.git(['add', '-A']);
  return repo;
}

test('a project directory with a line break in the list of tsc is S2-TOOL (the real tsc)', { skip: missing('tsc') }, async () => {
  const repo = lineBreakProject();
  const ctx = await checkContext(repo, { ids: ['ARCH-TSCONFIG'] });
  assert.ok((await ctx.files()).includes('packages/a\nb/tsconfig.json'), 'git lists the project');
  await assert.rejects(units.check(ctx), toolError(/^tsc reported "b\/tsconfig\.json", which is no member directory with a representable path/));
});

test('a line inside the block of projects that is no project line is S2-TOOL (a listing as tsc prints it)', async () => {
  const repo = lineBreakProject();
  const listing = { code: 0, signal: null, stdout: '1:00:00 PM - Projects in this build: \r\n    * packages/pkg-a/tsconfig.json\r\n    * packages/a\nb/tsconfig.json\r\n    * tsconfig.json\n\n1:00:00 PM - done\n', stderr: '' };
  await assert.rejects(units.check(await checkContext(repo, { ids: ['ARCH-TSCONFIG'], run: failingRun('tsc', listing, []) })), toolError(/"b\/tsconfig\.json"/));
  const plain = { code: 0, signal: null, stdout: '1:00:00 PM - Projects in this build: \r\n    * packages/pkg-a/tsconfig.json\r\n    * tsconfig.json\n\n1:00:00 PM - Project is up to date\n', stderr: '' };
  assert.deepEqual((await units.check(await checkContext(archRepo(), { ids: ['ARCH-TSCONFIG'], run: failingRun('tsc', plain, []) }))).findings, []);
});

test('a uv member whose name ends with a carriage return is S2-TOOL, not dropped', { skip: missingAny('pnpm', 'uv') }, async () => {
  const repo = archRepo();
  mkdirSync(join(repo.root, 'pylibs', 'lib-b\r'));
  writeFileSync(join(repo.root, 'pylibs', 'lib-b\r', 'pyproject.toml'), '[project]\nname = "lib-b-cr"\nversion = "0"\n');
  repo.git(['add', '-A']);
  const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'] });
  assert.ok((await ctx.files()).includes('pylibs/lib-b\r/pyproject.toml'), 'git lists the member');
  await assert.rejects(units.check(ctx), toolError(/^uv reported "[^"]*pylibs\/lib-b\\r", which is no member directory/));
});

test('a result that the time limit stopped is S2-TOOL that names the tool and the limit, whatever its exit code', { skip: missingAny('uv') }, async () => {
  const repo = archRepo();
  for (const code of [143, 0]) {
    const stopped = { code, signal: null, stdout: code === 0 ? '[]' : '', stderr: '', timedOut: true };
    await assert.rejects(
      units.check(await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', stopped, []) })),
      toolError(/^pnpm ls -r --depth -1 --json was stopped by the time limit of 120 s$/),
      `code ${code}`,
    );
  }
});

test('export keys with lone surrogates and U+FFFD give three fingerprints', async () => {
  const keys = ['./\ud800', './\udc00', './�'];
  const repo = archRepo((m) => {
    m.files['packages/pkg-a/package.json'] = `${JSON.stringify({ name: 'pkg-a', exports: { '.': './dist/index.js', ...Object.fromEntries(keys.map((k, i) => [k, `./x${i}.js`])) } })}\n`;
  });
  const { findings } = await units.check(await checkContext(repo, { ids: ['ARCH-EXPORTS'] }));
  assert.equal(findings.length, 3, JSON.stringify(findings));
  assert.deepEqual(findings.map((f) => f.subject).sort(), [
    'export "./\\ud800" is not an entrypoint of unit unit-pkg-a',
    'export "./\\udc00" is not an entrypoint of unit unit-pkg-a',
    'export ./� is not an entrypoint of unit unit-pkg-a',
  ].sort());
  const final = finalizeFindings(findings, [{ id: 'ARCH-EXPORTS' }]);
  assert.equal(new Set(final.map((f) => f.fingerprint)).size, 3);
});
