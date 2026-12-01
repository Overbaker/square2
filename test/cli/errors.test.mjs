import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { cli, shown } from '../support/cli-fixture.mjs';
import { archRepo, cleanup } from '../support/repo-fixture.mjs';

after(cleanup);

test('an error that is no ToolError is a fault of the tool: one line [S2-TOOL] internal error, the stack on standard error, exit 2', async () => {
  const repo = archRepo();
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async () => { throw new TypeError('a bug in the listing\nsecond line'); };
  const r = await cli(['check'], { cwd: repo.root, run });
  assert.equal(r.code, 2, shown(r));
  assert.equal(r.stdout, '[S2-TOOL] internal error: a bug in the listing\n');
  assert.match(r.stderr, /^TypeError: a bug in the listing\nsecond line\n {4}at /);
});

test('a ToolError is one line on standard output and exit 2', async () => {
  const repo = archRepo();
  /** @type {import('../../src/base/process.mjs').Run} */
  const run = async () => { throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES', errno: -13 }); };
  const r = await cli(['check'], { cwd: repo.root, run });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-TOOL\] .*could not run: spawn EACCES — Instead: /m);
  assert.doesNotMatch(r.stdout, /internal error/);
  assert.doesNotMatch(r.stderr, /^\s+at /m);
});
