import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { check as units, discoverMembers } from '../../src/checks/builtin/units.mjs';
import { archRepo, checkContext, cleanup, failingRun, missingAny } from '../support/repo-fixture.mjs';

after(cleanup);

const NEEDS = missingAny('uv', 'tsc');

test('the member listing: an error of the operating system and an output past the limit are S2-TOOL', { skip: NEEDS }, async () => {
  const repo = archRepo();
  const cases = [
    Object.assign(new Error('spawn pnpm EACCES'), { code: 'EACCES', errno: -13, syscall: 'spawn pnpm' }),
    Object.assign(new RangeError('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }),
  ];
  for (const outcome of cases) {
    const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', outcome, []) });
    await assert.rejects(units.check(ctx), (err) => err instanceof ToolError && err.code === 'S2-TOOL' && /could not run/.test(err.message), outcome.message);
  }
});

test('the member listing: a missing program with errno ENOENT tries the next candidate and ends as not installed', { skip: NEEDS }, async () => {
  const repo = archRepo();
  const enoent = Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT', errno: -2, syscall: 'spawn pnpm' });
  const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', enoent, []) });
  await assert.rejects(units.check(ctx), (err) => err instanceof ToolError && err.code === 'S2-TOOL' && /pnpm is not installed$/.test(err.message));
});

test('the member listing: an error of the tool\'s own code is not caught', { skip: NEEDS }, async () => {
  const repo = archRepo();
  for (const bug of [new TypeError('a bug'), new RangeError('timeoutMs must be a positive number'), new Error('plain'), Object.assign(new TypeError('bad argument'), { code: 'ERR_INVALID_ARG_TYPE' })]) {
    const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', bug, []) });
    await assert.rejects(units.check(ctx), (err) => err === bug, bug.message);
  }
});

test('the member listing: an error of the code whose text code starts with E is not taken for a failing tool', { skip: NEEDS }, async () => {
  const repo = archRepo();
  for (const bug of [Object.assign(new Error('nothing listed'), { code: 'EMPTY' }), Object.assign(new Error('too old'), { code: 'EXPIRED' }), Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })]) {
    const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', bug, []) });
    await assert.rejects(units.check(ctx), (err) => err === bug, bug.message);
  }
});

test('the member listing names a missing workspace directory as the model writes it, and an error of the system by its code', async () => {
  const repo = archRepo();
  const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'] });
  await assert.rejects(discoverMembers(ctx, /** @type {any} */ ({ id: 'py', kind: 'uv', dir: 'nowhere/below', root: 'aggregator' }), []), (err) => err instanceof ToolError && err.message === 'cannot run uv workspace list --paths: the directory nowhere/below does not exist');
  const denied = Object.assign(new Error(`spawn ${repo.root}/node_modules/.bin/pnpm EACCES`), { code: 'EACCES', errno: -13, syscall: `spawn ${repo.root}/node_modules/.bin/pnpm` });
  const failing = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', denied, []) });
  await assert.rejects(discoverMembers(failing, /** @type {any} */ ({ id: 'js', kind: 'pnpm', dir: '.', root: 'aggregator' }), []), (err) => err instanceof ToolError && err.message === 'pnpm ls -r --depth -1 --json could not run: spawn EACCES' && !err.line.includes(repo.root));
});

test('the member listing: a program that the time limit stopped gives its last lines as notices', { skip: NEEDS }, async () => {
  const repo = archRepo();
  const stopped = { code: null, signal: 'SIGTERM', stdout: '', stderr: 'resolving the workspace\n', timedOut: true };
  const ctx = await checkContext(repo, { ids: ['ARCH-UNIT'], run: failingRun('pnpm', /** @type {any} */ (stopped), []) });
  await assert.rejects(units.check(ctx), (err) => err instanceof ToolError && err.message === 'pnpm ls -r --depth -1 --json was stopped by the time limit of 120 s');
  assert.deepEqual(ctx.notices, ['pnpm ls -r --depth -1 --json: resolving the workspace']);
});
