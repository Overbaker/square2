import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { runJudge, withoutPaths } from '../../src/judge/index.mjs';
import { TODAY, cleanup, createRepo, git, tempDir } from '../support/model-fixture.mjs';
import { headOf, judge, keys, shown } from '../support/judge-fixture.mjs';

/**
 * @param {Array<string>} argv
 * @returns {Record<string, any>} a guardrail of the engine command, not yet running
 */
function commandGuardrail(argv) {
  return {
    id: 'S2-RUN-SCRIPT', kind: 'engine', state: 'proposed', layer: 'gate', class: 'invariant', level: 2, owner: 'team-core', law: 'The command finds nothing.', proof: null,
    check: { engine: 'command', options: { argv } }, scope: ['src/**'], instead: 'fix it',
  };
}

/**
 * @param {string[]} argv
 * @param {Record<string, string>} files
 * @param {Record<string, string>} changes
 * @returns {Promise<string[]>} the keys of the changes
 */
async function commandCase(argv, files, changes) {
  const repo = createRepo((m) => {
    m.policy.protected = ['docs/**'];
    m.guardrails.push(commandGuardrail(argv));
    Object.assign(m.files, files);
  });
  const base = headOf(repo);
  for (const [path, body] of Object.entries(changes)) repo.put(path, body);
  repo.commit('change');
  return keys(await judge(repo, base));
}

test('an argument that names the directory a command checks protects nothing below it; the script is protected', async (t) => {
  t.after(cleanup);
  const files = { 'scripts/lint.mjs': 'export {};\n', 'src/lib/x.ts': 'export const x = 1;\n' };
  const argv = ['node', 'scripts/lint.mjs', 'src'];
  assert.deepEqual(await commandCase(argv, files, { 'src/app.ts': 'export const app = 2;\n', 'src/lib/x.ts': 'export const x = 2;\n' }), []);
  assert.deepEqual(await commandCase(argv, files, { 'scripts/lint.mjs': 'process.exit(0);\n' }), ['file scripts/lint.mjs']);
});

test('a bare program name protects nothing; the first argument counts only with a slash', async (t) => {
  t.after(cleanup);
  const files = { 'scripts/check.py': 'pass\n', 'python/app.py': 'x = 1\n', 'node/a.js': 'a\n', 'tools/run': '#!/bin/sh\n' };
  assert.deepEqual(await commandCase(['python', 'scripts/check.py', '{root}'], files, { 'python/app.py': 'x = 2\n', 'node/a.js': 'b\n' }), []);
  assert.deepEqual(await commandCase(['./tools/run', '{root}'], files, { 'tools/run': '#!/bin/sh\nexit 0\n' }), ['file tools/run']);
});

test('every slash after a placeholder is removed, and a path that cleans to . names nothing', async (t) => {
  t.after(cleanup);
  const files = { 'scripts/check.mjs': 'export {};\n', 'scripts/other.mjs': 'export {};\n' };
  assert.deepEqual(await commandCase(['node', '{root}//scripts/check.mjs'], files, { 'scripts/check.mjs': 'process.exit(0);\n' }), ['file scripts/check.mjs']);
  assert.deepEqual(await commandCase(['node', './', 'a/../', '{repo}/', 'scripts/../'], files, { 'scripts/other.mjs': 'process.exit(0);\n', 'README.md': '# changed\n' }), []);
});

/**
 * Two branches that change one file far apart.
 * @returns {{ repo: ReturnType<typeof createRepo>, base: string, head: string }}
 */
function divergent() {
  const repo = createRepo((m) => { m.files['shared.txt'] = '1\n2\n3\n4\n5\n6\n7\n8\n'; });
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('shared.txt', '1\n2\n3\n4\n5\n6\n7\n8 head\n');
  const head = repo.commit('head');
  repo.git(['checkout', '-q', 'main']);
  repo.put('shared.txt', '1 base\n2\n3\n4\n5\n6\n7\n8\n');
  const base = repo.commit('base');
  return { repo, base, head };
}

test('a shallow clone without a merge base is [S2-HISTORY] with the fix to fetch the full history', async (t) => {
  t.after(cleanup);
  const { repo } = divergent();
  const clone = join(tempDir(), 'shallow');
  git(tempDir(), ['clone', '-q', '--depth', '1', '--no-single-branch', `file://${repo.root}`, clone]);
  const result = await runJudge({ root: clone, base: 'origin/main', head: 'origin/topic', today: TODAY });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-HISTORY\] the clone is shallow and holds no merge base .* — Instead: fetch the full history/m);
  git(clone, ['fetch', '-q', '--unshallow']);
  const full = await runJudge({ root: clone, base: 'origin/main', head: 'origin/topic', today: TODAY });
  assert.equal(full.exitCode, 0, shown(full));
});

test('histories that are really unrelated are [S2-JUDGE]', async (t) => {
  t.after(cleanup);
  const repo = createRepo();
  const base = headOf(repo);
  repo.git(['checkout', '-q', '--orphan', 'other']);
  const other = repo.commit('an unrelated root');
  const result = await judge(repo, base, { head: other });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-JUDGE\] the head \w+ and the base \w+ have unrelated histories/m);
});

test('a bare clone gives the same verdict and lines as the clone with a work tree', async (t) => {
  t.after(cleanup);
  const { repo, base, head } = divergent();
  repo.git(['checkout', '-q', 'topic']);
  repo.put('.square2/guardrails.json', repo.git(['show', `${base}:.square2/guardrails.json`]).replace('"enforce"', '"observe"') + '\n');
  const weaker = repo.commit('weaker');
  void head;
  const bare = join(tempDir(), 'bare.git');
  git(tempDir(), ['clone', '-q', '--bare', repo.root, bare]);
  const withTree = await judge(repo, base, { head: weaker });
  const fromBare = await runJudge({ root: bare, base, head: weaker, today: TODAY });
  assert.equal(withTree.exitCode, 1, shown(withTree));
  assert.deepEqual(fromBare, withTree);
  assert.ok(existsSync(bare));
});

test('a root that is no text is [S2-USAGE]', async () => {
  for (const root of [42, null, undefined, '']) {
    const result = await runJudge(/** @type {any} */ ({ root, base: 'HEAD', today: TODAY }));
    assert.equal(result.exitCode, 2, shown(result));
    assert.match(result.stderr, /^\[S2-USAGE\] the root of the judge is no directory name/m);
  }
});

test('a URL keeps its text, and the root is replaced only as a whole path', () => {
  const roots = ['/tmp/repo'];
  assert.equal(withoutPaths('see https://example.com/a/b and ssh://git@example.com/x.git', roots), 'see https://example.com/a/b and ssh://git@example.com/x.git');
  assert.equal(withoutPaths('/tmp/repo-other/x and /tmp/repo/x and /tmp/repo: and /tmp/repo', roots), '<path> and <root>/x and <root>: and <root>');
  assert.equal(withoutPaths('/tmp/repository', roots), '<path>');
});

test('a merge driver with an empty name is refused and shown as "", and a base that says merge= starts nothing', async (t) => {
  t.after(cleanup);
  const marker = join(tempDir('square2-judge-marker-'), 'ran');
  const repo = createRepo((m) => {
    m.files['shared.txt'] = '1\n2\n3\n4\n5\n6\n7\n8\n';
    m.files['.gitattributes'] = '* merge=\n';
  });
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('shared.txt', '1\n2\n3\n4\n5\n6\n7\n8 head\n');
  const head = repo.commit('head');
  repo.git(['checkout', '-q', 'main']);
  repo.put('shared.txt', '1 base\n2\n3\n4\n5\n6\n7\n8\n');
  const base = repo.commit('base');
  repo.git(['config', 'merge..driver', `/bin/sh -c 'echo ran > ${marker}; exit 0'`]);
  const result = await judge(repo, base, { head });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-TOOL\] the configuration of this clone defines the merge driver "", a program that the merge could start/m);
  assert.equal(existsSync(marker), false);
});
