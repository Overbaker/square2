import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveNodeBin } from '../../src/checks/engine-util.mjs';
import { main } from '../../src/cli/main.mjs';
import { ANCHORS, TODAY, cleanup, createRepo, decision } from '../support/model-fixture.mjs';

after(cleanup);

const TOOLS = process.env.SQUARE2_TOOLS_REPO ?? '';
const HAVE_DEPCRUISE = TOOLS !== '' && existsSync(join(TOOLS, 'node_modules', 'dependency-cruiser', 'package.json'));
const ID = 'S2-DEP-NO-LIB';

/** A pnpm-style workspace: app `a` reaches `@w/lib` through a link in its own node_modules; HEAD starts to use it. */
function workspaceRepo() {
  const repo = createRepo((m) => {
    m.policy.engines = { depcruise: { config: '.dependency-cruiser.cjs' } };
    m.guardrails = [{
      id: ID,
      kind: 'engine',
      state: 'enforce',
      layer: 'gate',
      class: 'invariant',
      level: 2,
      owner: 'team-core',
      law: 'Apps do not depend on the lib package.',
      proof: decision(ID, 'no-vendor'),
      check: { engine: 'depcruise' },
      scope: ['apps/**'],
      instead: 'do not use lib',
    }];
    m.files = {
      [ANCHORS]: '# Decisions\n\n<a id="no-vendor"></a>\n## No lib\n',
      '.gitignore': 'node_modules/\n',
      'package.json': '{ "name": "root", "private": true }\n',
      'packages/lib/package.json': '{ "name": "@w/lib", "version": "1.0.0", "main": "index.js" }\n',
      'packages/lib/index.js': 'module.exports = 1;\n',
      'apps/a/package.json': '{ "name": "a", "private": true }\n',
      'apps/a/src/x.js': 'module.exports = 0;\n',
      '.dependency-cruiser.cjs': "module.exports = { forbidden: [{ name: 'no-lib', severity: 'error', from: { path: '^apps/' }, to: { path: '^packages/lib/' } }], options: { doNotFollow: { path: 'node_modules' } } };\n",
      [`.square2/fixtures/${ID}/bad/apps/x.js`]: "require('../packages/lib/index.js');\n",
      [`.square2/fixtures/${ID}/bad/packages/lib/index.js`]: '',
      [`.square2/fixtures/${ID}/good/apps/x.js`]: 'module.exports = 0;\n',
    };
  });
  mkdirSync(join(repo.root, 'apps', 'a', 'node_modules', '@w'), { recursive: true });
  symlinkSync('../../../../packages/lib', join(repo.root, 'apps', 'a', 'node_modules', '@w', 'lib'));
  mkdirSync(join(repo.root, 'node_modules', '.pnpm', 'pkg@1'), { recursive: true });
  writeFileSync(join(repo.root, 'node_modules', '.pnpm', 'pkg@1', 'index.js'), '');
  repo.put('apps/a/src/x.js', "module.exports = require('@w/lib');\n");
  repo.commit('a uses lib');
  return repo;
}

test('real depcruise replay resolves a workspace package dependency', { skip: !HAVE_DEPCRUISE && 'set SQUARE2_TOOLS_REPO to a repository with the real tools installed' }, async () => {
  const repo = workspaceRepo();
  let out = '';
  let err = '';
  const code = await main(['replay', '--guardrail', ID, '--commit', 'HEAD'], {
    cwd: repo.root,
    env: { SQUARE2_TODAY: TODAY },
    stdout: (t) => { out += t; },
    stderr: (t) => { err += t; },
    resolveBin: (name, pkg) => resolveNodeBin(TOOLS, name, pkg),
  });
  assert.equal(code, 0, out + err);
  const report = JSON.parse(out);
  assert.equal(report.commit.fires, true, out + err);
  assert.match(err, /^ {2}\[S2-DEP-NO-LIB\] apps\/a\/src\/x\.js\b.*@w\/lib/m);
  assert.equal(report.parent.fires, false);
});
