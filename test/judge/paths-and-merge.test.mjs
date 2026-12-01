import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolTreeSha256 } from '../../src/base/tool-tree.mjs';
import { admittingApproval } from '../../src/judge/approvals.mjs';
import { withoutPaths } from '../../src/judge/index.mjs';
import { ENGINE_ID, TODAY, cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';
import { approval, headOf, judge, keys, shown, writeGuardrails } from '../support/judge-fixture.mjs';

after(cleanup);

const CHILD = fileURLToPath(new URL('../support/judge-child.mjs', import.meta.url));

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

test('a command argument that names a directory protects nothing below it', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['docs/**'];
    m.guardrails.push(commandGuardrail(['node', 'tools/check', '{root}']));
    m.files['tools/check/index.js'] = 'export {};\n';
    m.files['tools/checker.js'] = 'export {};\n';
  });
  const base = headOf(repo);
  repo.put('tools/check/index.js', 'process.exit(0);\n');
  repo.put('tools/check/lib/new.js', 'export {};\n');
  repo.put('tools/checker.js', 'process.exit(0);\n');
  repo.commit('change the checker');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 0, shown(result));
  assert.deepEqual(keys(result), []);
});

test('a path after the = of an option is protected', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['docs/**'];
    m.guardrails.push(commandGuardrail(['node', 'scripts/run.mjs', '--rules=cfg/rules.json', '--out={root}/cfg/out', '--level=2']));
    m.files['scripts/run.mjs'] = 'export {};\n';
    m.files['cfg/rules.json'] = '{ "strict": true }\n';
    m.files['cfg/out/a.txt'] = 'a\n';
  });
  const base = headOf(repo);
  repo.put('cfg/rules.json', '{ "strict": false }\n');
  repo.put('cfg/out/a.txt', 'b\n');
  repo.commit('weaker rules');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['file cfg/rules.json']);
});

test('an engine configuration that names a directory protects every file below it', async () => {
  const repo = createRepo((m) => {
    m.policy.protected = ['docs/**'];
    m.policy.engines = { ruff: { config: 'lint' } };
    m.files['lint/rules/a.toml'] = 'select = ["E"]\n';
  });
  const base = headOf(repo);
  repo.put('lint/rules/a.toml', 'select = []\n');
  repo.commit('select nothing');
  const result = await judge(repo, base);
  assert.equal(result.exitCode, 1, shown(result));
  assert.deepEqual(keys(result), ['file lint/rules/a.toml']);
});

/**
 * A repository where the base and the head change one file far apart, so the merge reads both.
 * @param {(m: import('../support/model-fixture.mjs').ModelSpec) => void} [edit]
 */
function divergent(edit) {
  const repo = createRepo((m) => {
    m.files['shared.txt'] = '1\n2\n3\n4\n5\n6\n7\n8\n';
    if (edit) edit(m);
  });
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('shared.txt', '1\n2\n3\n4\n5\n6\n7\n8 head\n');
  const head = repo.commit('head');
  repo.git(['checkout', '-q', 'main']);
  repo.put('shared.txt', '1 base\n2\n3\n4\n5\n6\n7\n8\n');
  const base = repo.commit('base');
  repo.git(['checkout', '-q', 'topic']);
  return { repo, base, head };
}

test('a clone whose configuration defines a merge driver is refused, also as the default merge', async () => {
  const { repo, base, head } = divergent();
  const marker = join(tempDir('square2-judge-marker-'), 'ran');
  repo.git(['config', 'merge.hostile.driver', `/bin/sh -c 'echo ran > ${marker}; exit 0'`]);
  repo.git(['config', 'merge.default', 'hostile']);
  const result = await judge(repo, base, { head });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-TOOL\] the configuration of this clone defines the merge driver hostile, .* — Instead: run the judge in a clone whose configuration defines no merge driver/m);
  assert.equal(existsSync(marker), false);
});

test('a merge driver that the head defines through an include of the clone is refused, and nothing of the head runs', async () => {
  const marker = join(tempDir('square2-judge-marker-'), 'ran');
  const { repo, base, head } = divergent((m) => { m.files['.gitattributes'] = '* merge=hostile\n'; });
  repo.put('.gitconfig', `[merge "hostile"]\n\tdriver = /bin/sh -c 'echo ran > ${marker}; exit 0'\n`);
  const withDriver = repo.commit('the head defines the driver');
  repo.git(['config', 'include.path', '../.gitconfig']);
  const result = await judge(repo, base, { head: withDriver });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-TOOL\] the configuration of this clone defines the merge driver hostile/m);
  assert.equal(existsSync(marker), false);
  void head;
});

test('the default merge and renormalization of the clone do not count', async () => {
  const { repo, base, head } = divergent();
  const plain = await judge(repo, base, { head });
  assert.equal(plain.exitCode, 0, shown(plain));
  repo.git(['config', 'merge.default', 'binary']);
  repo.git(['config', 'merge.renormalize', 'true']);
  const configured = await judge(repo, base, { head });
  assert.equal(configured.exitCode, 0, shown(configured));
  assert.equal(configured.stdout, plain.stdout);
  assert.equal(configured.policy?.merged_tree, plain.policy?.merged_tree);
});

test('a copy of the tool that cannot be read is [S2-VENDOR] without a path', async () => {
  const tool = join(tempDir('square2-judge-tool-'), 'tool');
  mkdirSync(tool);
  writeFileSync(join(tool, 'a.mjs'), 'export {};\n');
  const repo = createRepo((m) => { m.lock = { version: '0.2.0', commit: 'a'.repeat(40), tree_sha256: toolTreeSha256(tool) }; });
  const missing = join(tool, 'missing');
  const result = await judge(repo, headOf(repo), { toolRoot: missing });
  assert.equal(result.exitCode, 2, shown(result));
  assert.match(result.stderr, /^\[S2-VENDOR\] the copy of the tool cannot be read \(ENOENT\) — /m);
  assert.ok(!result.stderr.includes(tool), result.stderr);
  assert.deepEqual(result.diagnostics, [result.stderr.trim()]);
});

test('a root two levels below the top gives the same lines as the top, conflict paths included', async () => {
  const repo = createRepo((m) => {
    m.files['a/b/keep.txt'] = 'keep\n';
    m.files['scripts/run.sh'] = 'echo one\n';
  });
  const below = { ...repo, root: join(repo.root, 'a', 'b') };
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('scripts/run.sh', 'echo topic\n');
  writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, state: 'observe' } : g)));
  const topic = repo.commit('topic');
  repo.git(['checkout', '-q', 'main']);
  const fork = headOf(repo);
  const fromTop = await judge(repo, fork, { head: topic });
  const fromBelow = await judge(below, fork, { head: topic });
  assert.equal(fromTop.exitCode, 1, shown(fromTop));
  assert.deepEqual(fromBelow, fromTop);

  repo.put('scripts/run.sh', 'echo main\n');
  const base = repo.commit('main changes the same line');
  const conflictTop = await judge(repo, base, { head: topic });
  const conflictBelow = await judge(below, base, { head: topic });
  assert.equal(conflictTop.exitCode, 2, shown(conflictTop));
  assert.match(conflictTop.stderr, /\(scripts\/run\.sh\)/);
  assert.equal(conflictBelow.stderr, conflictTop.stderr);
  assert.doesNotMatch(conflictBelow.stderr, /\.\.\//);
});

test('every message of git loses the paths of the machine: the root, quoted paths with spaces, paths after a backtick or a bracket', () => {
  const roots = ['/work/clone/a/b', '/work/clone'];
  assert.equal(withoutPaths('fatal: cannot read /work/clone/.git/x', roots), 'fatal: cannot read <root>/.git/x');
  assert.equal(withoutPaths("fatal: cannot open '/tmp/a dir/b c.txt': denied", roots), "fatal: cannot open '<path>': denied");
  assert.equal(withoutPaths('fatal: "/var/x y/z" and `/opt/tool dir/bin` and (/etc/gitconfig) and [/srv/pack]', roots), 'fatal: "<path>" and `<path>` and (<path>) and [<path>]');
  assert.equal(withoutPaths('error: unable to read /var/lib/git/objects/pack/x.pack', roots), 'error: unable to read <path>');
  assert.equal(withoutPaths('see `/usr/share/x` now', []), 'see `<path>` now');
  assert.equal(withoutPaths('a/b relative and 1/2', roots), 'a/b relative and 1/2');
});

/**
 * @param {string} stage the git command the fake git fails
 * @param {string} stderr what it prints on standard error
 * @param {number} code its exit code
 * @returns {string} a directory with node and a git that fails at the stage, which otherwise is the real git
 */
function pathWithFailingGit(stage, stderr, code) {
  const bin = join(tempDir('square2-judge-git-'), 'bin');
  mkdirSync(bin);
  const real = realpathSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim());
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do if [ "$a" = ${stage} ]; then printf '%s\\n' "${stderr}" >&2; exit ${code}; fi; done\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);
  symlinkSync(process.execPath, join(bin, 'node'));
  return bin;
}

/**
 * @param {ReturnType<typeof createRepo>} repo
 * @param {string} base
 * @param {string} bin
 * @returns {import('../../src/judge/index.mjs').JudgeResult}
 */
function judgeWith(repo, base, bin) {
  const home = tempDir('square2-judge-home-');
  const r = spawnSync(process.execPath, [CHILD, JSON.stringify({ root: repo.root, base, today: TODAY })], { encoding: 'utf8', env: { PATH: bin, HOME: home }, cwd: home });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('a merge that git refuses names no path of the machine, quoted with spaces or after a backtick', () => {
  const repo = createRepo();
  const base = headOf(repo);
  repo.put('src/other.ts', 'export const other = 1;\n');
  repo.commit('a change');
  const result = judgeWith(repo, base, pathWithFailingGit('merge-tree', "fatal: cannot open '$PWD/a dir/x y' or \\`/opt/some tool/bin\\` or /var/tmp/z", 128));
  assert.equal(result.exitCode, 2, result.stderr);
  assert.match(result.stderr, /^\[S2-TOOL\] git merge-tree refused to merge the head \w+ into the base \w+: cannot open '<root>\/a dir\/x y' or `<path>` or <path> — /m);
  assert.ok(!result.stderr.includes(repo.root), result.stderr);
});

test('a git error names no path outside the root', () => {
  const repo = createRepo();
  const base = headOf(repo);
  repo.put('src/other.ts', 'export const other = 1;\n');
  repo.commit('a change');
  const result = judgeWith(repo, base, pathWithFailingGit('diff-tree', 'fatal: unable to read /var/lib/elsewhere/objects/pack/p.idx', 3));
  assert.equal(result.exitCode, 2, result.stderr);
  assert.match(result.stderr, /^\[S2-TOOL\] git failed with exit code 3: fatal: unable to read <path> — /m);
  assert.ok(!result.stderr.includes('/var/lib'), result.stderr);
});

test('the result holds the date of the run in use, also for an exit 2 after the date was read', async () => {
  const repo = createRepo();
  const ok = await judge(repo, headOf(repo));
  assert.equal(ok.today, TODAY);
  const unknown = await judge(repo, 'f'.repeat(40));
  assert.equal(unknown.exitCode, 2);
  assert.equal(unknown.today, TODAY);
  const wrong = await judge(repo, headOf(repo), { today: 'soon' });
  assert.equal(wrong.exitCode, 2);
  assert.equal(wrong.today, null);
});

test('the approval with the lowest id is picked from a list in any order', () => {
  const digest = 'd'.repeat(64);
  const base = { policy: { approvers: ['approver-one'] }, evidence: { approvals: /** @type {any[]} */ ([approval(digest, { id: 'A-3' }), approval(digest, { id: 'A-1' }), approval(digest, { id: 'A-2' })]) } };
  assert.equal(admittingApproval(base, digest)?.id, 'A-1');
});
