import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { delimiter, join } from 'node:path';
import { REPO, bin, cli, shown, snapshot, write } from '../support/cli-fixture.mjs';
import { historyRepo, treeState } from '../support/learn-fixture.mjs';
import { cleanup, tempDir } from '../support/model-fixture.mjs';
import { copyMiniRepoV2, edit } from '../support/pipeline-fixture.mjs';

after(cleanup);

test('replay runs with the hooks of the repository off: a post-checkout hook does not run', async () => {
  const { repo, c1 } = historyRepo();
  const marker = join(tempDir('square2-cli-hook-'), 'ran');
  writeFileSync(join(repo.root, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  const before = treeState(repo.root);
  const r = bin(['replay', '--guardrail', 'S2-NO-VENDOR', '--commit', c1], { cwd: repo.root });
  assert.equal(r.code, 0, shown(r));
  assert.equal(JSON.parse(r.stdout).commit.fires, true);
  assert.equal(existsSync(marker), false, 'the post-checkout hook ran inside the replay worktree');
  assert.deepEqual(treeState(repo.root), before);
});

test('real engines through the binary report a violation that was just added: suppressions (TypeScript) and command', () => {
  const dir = copyMiniRepoV2();
  write(dir, 'apps/web/src/added.ts', '// @ts-ignore\nexport const added = 1;\n');
  write(dir, 'routes/published.txt', `${readFileSync(join(dir, 'routes', 'published.txt'), 'utf8')}orders.added slow\n`);
  const r = bin(['check', '--only', 'S2-SUPPRESS-*,S2-ROUTE-*'], { cwd: dir });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /^\[S2-SUPPRESS-BARE\] apps\/web\/src\/added\.ts:1 /m);
  assert.match(r.stdout, /^\[S2-SUPPRESS-UNREGISTERED\] apps\/web\/src\/added\.ts:1 /m);
  assert.match(r.stdout, /^\[S2-ROUTE-LANES\] routes\/published\.txt/m);
});

for (const [engine, pkg] of /** @type {const} */ ([['depcruise', 'dependency-cruiser'], ['eslint', 'eslint']])) {
  const here = existsSync(join(REPO, 'node_modules', pkg, 'package.json'));
  test(`real ${engine} through the binary reports a violation that was just added`, { skip: !here && `${pkg} is not installed in this repository` }, () => {
    const dir = copyMiniRepoV2();
    write(dir, 'apps/web/src/added.ts', "import pg from 'pg';\nconsole.log(pg);\n");
    const r = bin(['check', '--only', engine === 'depcruise' ? 'S2-DEP-*' : 'S2-LINT-*'], { cwd: dir });
    assert.equal(r.code, 1, shown(r));
    assert.match(r.stdout, /apps\/web\/src\/added\.ts/);
  });
}

const RUFF = (process.env.PATH ?? '').split(delimiter).some((d) => d !== '' && existsSync(join(d, 'ruff')));
test('real ruff through the binary reports a violation that was just added', { skip: !RUFF && 'ruff is not on PATH' }, () => {
  const dir = copyMiniRepoV2();
  write(dir, 'python/pkg/added.py', 'import requests\n');
  const r = bin(['check', '--only', 'S2-PY-*'], { cwd: dir });
  assert.equal(r.code, 1, shown(r));
  assert.match(r.stdout, /^\[S2-PY-BANNED-IMPORT\] python\/pkg\/added\.py:1 /m);
});

test('selftest --only with a glob that matches nothing is exit 2', async () => {
  const dir = copyMiniRepoV2();
  const r = await cli(['selftest', '--only', 'S2-NOPE-*'], { cwd: dir, fakes: true });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-USAGE\] /m);
});

test('baseline grow and baseline shrink are refused while exceptions.json is invalid, and write nothing', async () => {
  const dir = copyMiniRepoV2();
  edit(dir, '.square2/exceptions.json', (t) => t.replace('"scope": "apps/web/legacy/**"', '"scope": "**"'));
  for (const args of [['baseline', 'shrink'], ['baseline', 'grow', '--approval', 'A-0001']]) {
    const before = snapshot(dir);
    const r = await cli(args, { cwd: dir, fakes: true });
    assert.equal(r.code, 2, `${args.join(' ')}: ${shown(r)}`);
    assert.match(r.stdout, /^\[S2-MODEL\] .*exceptions/m);
    assert.deepEqual(snapshot(dir), before);
  }
});

test('a write of the report that fails half way leaves the old file and no temporary file', async () => {
  const dir = copyMiniRepoV2();
  const out = tempDir('square2-cli-halfway-');
  const path = join(out, 'r.json');
  writeFileSync(path, 'the old report\n');
  const original = fs.writeFileSync;
  fs.writeFileSync = /** @type {typeof fs.writeFileSync} */ ((file, data, ...rest) => {
    if (typeof file === 'string' && file.startsWith(out)) {
      original(file, String(data).slice(0, 10), ...rest);
      throw Object.assign(new Error(`ENOSPC: no space left on device, write '${file}'`), { code: 'ENOSPC', errno: -28 });
    }
    return original(file, data, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const r = await cli(['check', '--report', path], { cwd: dir, fakes: true });
    assert.equal(r.code, 2, shown(r));
    assert.match(r.stdout, /^\[S2-TOOL\] cannot write r\.json \(ENOSPC\)/m);
    assert.doesNotMatch(r.stderr, /square2: ok/);
  } finally {
    fs.writeFileSync = original;
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(path, 'utf8'), 'the old report\n');
  assert.deepEqual(readdirSync(out), ['r.json']);
});

test('check --report naming an existing directory is S2-TOOL, exit 2, and leaves nothing behind', async () => {
  const dir = copyMiniRepoV2();
  const out = tempDir('square2-cli-dir-');
  const r = await cli(['check', '--report', out], { cwd: dir, fakes: true });
  assert.equal(r.code, 2, shown(r));
  assert.match(r.stdout, /^\[S2-TOOL\] cannot write /m);
  assert.deepEqual(readdirSync(out), []);
  assert.ok(!readdirSync(join(out, '..')).some((n) => n.startsWith(`.${out.split('/').pop()}`)));
});
