import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runSelftest } from '../../src/kernel/run.mjs';
import { shown } from '../support/pipeline-fixture.mjs';
import { TODAY, cleanup, itemsRegistry, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';
import { engineGuardrail } from '../support/model-fixture.mjs';
import { REGISTRY } from '../support/registry-fixture.mjs';
import { builtin } from '../support/repo-fixture.mjs';

after(cleanup);

const ID = 'S2-BUILT';

/** Reports flag.txt of the tree it is given when build/flag.txt of the checkout holds the word violation. */
const READS_FLAG = `import { existsSync, readFileSync } from 'node:fs';
if (existsSync('build/flag.txt') && readFileSync('build/flag.txt', 'utf8').includes('violation') && existsSync(process.argv[2] + '/flag.txt')) console.log(JSON.stringify({ path: 'flag.txt', subject: 'built flag' }));
`;

/** Imports the built module (it fails without it) and reports flag.txt of the tree it is given. */
const IMPORTS_BUILD = `const { flagged } = await import('../build/lib.mjs');
if (flagged(process.argv[2])) console.log(JSON.stringify({ path: 'flag.txt', subject: 'flag' }));
`;

const LIB = "import { existsSync } from 'node:fs';\nimport { join } from 'node:path';\nexport const flagged = (root) => existsSync(join(root, 'flag.txt'));\n";

/** Writes build/lib.mjs, as the build of a package would. */
const BUILD_LIB = `import { mkdirSync, writeFileSync } from 'node:fs';
mkdirSync('build', { recursive: true });
writeFileSync('build/lib.mjs', ${JSON.stringify(LIB)});
`;

/**
 * A repository with ARCH-REGISTRY (in `state`), one items registry with the prepare command
 * scripts/build.mjs, and a command guardrail that runs scripts/guard.mjs.
 * @param {{ state: 'observe' | 'enforce', build: string, guard: string, timeoutS?: number }} spec
 */
function repoOf(spec) {
  const generator = { argv: ['node', 'gen/items.mjs', '--out-root', '{out}'], ...(spec.timeoutS ? { timeout_s: spec.timeoutS } : {}) };
  return pipelineRepo({
    guardrails: [{ ...engineGuardrail(), id: ID, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/guard.mjs', '{root}'] } } }, { ...builtin(REGISTRY), state: spec.state }],
    registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/build.mjs'], generator })],
    files: {
      '.gitignore': '/build/\n',
      'scripts/build.mjs': spec.build,
      'scripts/guard.mjs': spec.guard,
      'flag.txt': 'x\n',
      [`.square2/fixtures/${ID}/bad/flag.txt`]: 'x\n',
      [`.square2/fixtures/${ID}/good/other.txt`]: 'x\n',
    },
  });
}

/** @param {string} root @param {string} path @param {string} text */
function putIgnored(root, path, text) {
  mkdirSync(join(root, 'build'), { recursive: true });
  writeFileSync(join(root, path), text);
}

test('a failed prepare ends the run with exit 2 on a fresh checkout and on one with stale build output alike (ARCH-REGISTRY in observe)', { timeout: 60_000 }, async () => {
  const repo = repoOf({ state: 'observe', build: "console.error('cannot build');\nprocess.exit(3);\n", guard: READS_FLAG });
  const fresh = await pipeline(repo.root);
  putIgnored(repo.root, 'build/flag.txt', 'violation\n');
  const warm = await pipeline(repo.root);
  for (const r of [fresh, warm]) {
    assert.equal(r.exitCode, 2, shown(r));
    assert.deepEqual(r.stdout, ['[S2-TOOL] registry reg-items: the prepare command failed (exited 3): node scripts/build.mjs; checks may read its output, so the run ends without a verdict — Instead: make the prepare command of registry reg-items exit 0 in the checkout, then run square2 check again']);
    assert.ok(r.stderr.includes('registry reg-items: cannot build'), shown(r));
  }
  assert.deepEqual(warm.stderr, fresh.stderr);
});

test('a prepare stopped by its time limit, with a guardrail whose fixture imports the build output: fresh and warm give exit 2, the S2-TOOL line and the notice, no engine line', { timeout: 60_000 }, async () => {
  const repo = repoOf({ state: 'enforce', build: "console.error('building');\nsetTimeout(() => {}, 20000);\n", guard: IMPORTS_BUILD, timeoutS: 1 });
  const fresh = await pipeline(repo.root);
  putIgnored(repo.root, 'build/lib.mjs', LIB);
  const warm = await pipeline(repo.root);
  for (const r of [fresh, warm]) {
    assert.equal(r.exitCode, 2, shown(r));
    assert.deepEqual(r.stdout, ['[S2-TOOL] registry reg-items: the prepare command was stopped at its time limit of 1 s: node scripts/build.mjs; checks may read its output, so the run ends without a verdict — Instead: make it finish within the limit, or raise generator.timeout_s of registry reg-items in .square2/architecture.json']);
    assert.ok(r.stderr.includes('registry reg-items: building'), shown(r));
  }
});

test('selftest runs the prepare commands first: a fixture whose engine imports the build output gives the same result on a fresh and on a warm checkout', { timeout: 60_000 }, async () => {
  const repo = repoOf({ state: 'enforce', build: BUILD_LIB, guard: IMPORTS_BUILD });
  const fresh = await runSelftest({ root: repo.root, today: TODAY, concurrency: 4 });
  const warm = await runSelftest({ root: repo.root, today: TODAY, concurrency: 4 });
  assert.equal(fresh.exitCode, 0, [...fresh.stdout, ...fresh.stderr].join('\n'));
  assert.deepEqual(warm.stdout, fresh.stdout);
  assert.equal(warm.exitCode, fresh.exitCode);
});
