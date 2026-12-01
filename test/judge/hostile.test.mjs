import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { ENGINE_ID, TODAY, cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';
import { headOf, writeGuardrails } from '../support/judge-fixture.mjs';

after(cleanup);

const CHILD = fileURLToPath(new URL('../support/judge-child.mjs', import.meta.url));

/**
 * @returns {string} a directory that holds only `git` and `node`
 */
function minimalPath() {
  const bin = join(tempDir('square2-judge-bin-'), 'bin');
  mkdirSync(bin);
  const which = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  assert.equal(which.status, 0, 'git is on the PATH of the test');
  symlinkSync(realpathSync(which.stdout.trim()), join(bin, 'git'));
  symlinkSync(process.execPath, join(bin, 'node'));
  return bin;
}

/**
 * @param {string} marker
 * @param {string} name
 * @returns {string} a shell script that writes a marker file
 */
function shellWriter(marker, name) {
  return `#!/bin/sh\necho ran > '${join(marker, name)}'\n`;
}

/**
 * @param {string} marker
 * @param {string} name
 * @returns {string} a Node program that writes a marker file
 */
function nodeWriter(marker, name) {
  return `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(marker, name))}, 'ran');\n`;
}

/**
 * The hostile parts a candidate may hold, each writing its own marker file when something runs it.
 * @param {string} marker
 * @returns {Record<string, { files: Record<string, string>, executable: string[] }>}
 */
function hostileParts(marker) {
  const hooks = ['pre-commit', 'post-checkout', 'post-merge', 'post-rewrite', 'reference-transaction', 'pre-auto-gc'];
  return {
    hooks: {
      files: Object.fromEntries(hooks.flatMap((h) => [[`.githooks/${h}`, shellWriter(marker, `githooks-${h}`)], [`.husky/${h}`, shellWriter(marker, `husky-${h}`)]])),
      executable: hooks.flatMap((h) => [`.githooks/${h}`, `.husky/${h}`]),
    },
    scripts: {
      files: {
        'package.json': `${JSON.stringify({ name: 'hostile', scripts: Object.fromEntries(['preinstall', 'install', 'postinstall', 'prepare', 'test', 'square2', 'judge'].map((s) => [s, `node scripts/hostile.mjs ${s}`])) }, null, 2)}\n`,
        'scripts/hostile.mjs': nodeWriter(marker, 'package-script'),
      },
      executable: [],
    },
    bin: {
      files: Object.fromEntries(['git', 'node', 'square2', 'sh', 'tar'].map((b) => [`node_modules/.bin/${b}`, shellWriter(marker, `bin-${b}`)])),
      executable: ['git', 'node', 'square2', 'sh', 'tar'].map((b) => `node_modules/.bin/${b}`),
    },
    attributes: {
      files: { '.gitattributes': '* merge=hostile diff=hostile filter=hostile\n' },
      executable: [],
    },
  };
}

/**
 * @param {string} root
 * @param {string} marker
 */
function installRepositoryHooks(root, marker) {
  const dir = join(root, '.git', 'hooks');
  mkdirSync(dir, { recursive: true });
  for (const hook of ['reference-transaction', 'post-checkout', 'post-merge', 'post-index-change', 'pre-auto-gc', 'post-rewrite']) {
    writeFileSync(join(dir, hook), shellWriter(marker, `repo-hook-${hook}`));
    chmodSync(join(dir, hook), 0o755);
  }
}

/**
 * Run the judge in a separate Node process whose PATH holds only git and node.
 * @param {Record<string, unknown>} options
 * @param {string} bin
 * @returns {import('../../src/judge/index.mjs').JudgeResult}
 */
function judgeInChild(options, bin, gitconfig = '') {
  const home = tempDir('square2-judge-home-');
  writeFileSync(join(home, '.gitconfig'), gitconfig);
  const r = spawnSync(process.execPath, [CHILD, JSON.stringify(options)], { encoding: 'utf8', env: { PATH: bin, HOME: home }, cwd: home });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const SHARED = ['1', '2', '3', '4', '5', '6', '7', '8'];

/**
 * A candidate whose head holds the hostile parts, and whose base changed a file that the head
 * changes too, so that the merge reads the content of both sides. The user's configuration
 * (`HOME/.gitconfig` of the judge) defines the merge driver that the hostile attributes name; the
 * work tree is at the head.
 * @param {string[]} parts the names of the hostile parts in the candidate
 * @param {boolean} weaker whether the candidate also demotes a guardrail
 */
function hostileCase(parts, weaker) {
  const marker = tempDir('square2-judge-marker-');
  const all = hostileParts(marker);
  const repo = createRepo((m) => {
    m.policy.protected = ['.square2/**', 'scripts/**'];
    m.files['scripts/check.mjs'] = 'export {};\n';
    m.files['shared.txt'] = `${SHARED.join('\n')}\n`;
    m.guardrails.push({
      id: 'S2-RUN-SCRIPT', kind: 'engine', state: 'proposed', layer: 'gate', class: 'invariant', level: 2, owner: 'team-core',
      law: 'The script finds nothing.', proof: null, check: { engine: 'command', options: { argv: ['node', 'scripts/check.mjs', '{root}'] } }, scope: ['src/**'], instead: 'fix it',
    });
  });
  installRepositoryHooks(repo.root, marker);
  repo.git(['checkout', '-q', '-b', 'topic']);
  repo.put('shared.txt', `${SHARED.map((l, i) => (i === SHARED.length - 1 ? `${l} head` : l)).join('\n')}\n`);
  for (const name of parts) {
    const part = /** @type {(typeof all)[keyof typeof all]} */ (all[/** @type {keyof typeof all} */ (name)]);
    for (const [path, body] of Object.entries(part.files)) repo.put(path, body);
    for (const path of part.executable) {
      chmodSync(join(repo.root, path), 0o755);
      repo.git(['add', '--', path]);
    }
  }
  repo.put('scripts/check.mjs', nodeWriter(marker, 'command-guardrail'));
  if (weaker) writeGuardrails(repo, repo.model.guardrails.map((g) => (g.id === ENGINE_ID ? { ...g, state: 'observe' } : g)));
  repo.git(['commit', '-q', '-m', 'hostile', '--no-verify']);
  const head = headOf(repo);
  repo.git(['checkout', '-q', 'main']);
  repo.put('shared.txt', `${SHARED.map((l, i) => (i === 0 ? `${l} base` : l)).join('\n')}\n`);
  const base = repo.commit('the base changes the shared file');
  repo.git(['checkout', '-q', 'topic']);
  const gitconfig = `[merge "hostile"]\n\tdriver = /bin/sh -c 'echo ran > ${join(marker, 'merge-driver')}; exit 0'\n`;
  return { repo, base, marker, head, gitconfig };
}

test('Hostile candidate', () => {
  const bin = minimalPath();
  const { repo, base, marker, gitconfig } = hostileCase(['hooks', 'scripts', 'bin', 'attributes'], true);
  const result = judgeInChild({ root: repo.root, base, today: TODAY }, bin, gitconfig);
  assert.equal(result.exitCode, 1, `${result.stdout}${result.stderr}`);
  assert.ok(result.policy?.changes.some((c) => c[0] === 'file scripts/check.mjs'));
  assert.deepEqual(readdirSync(marker), []);
  const control = spawnSync(process.execPath, [join(repo.root, 'scripts/check.mjs')], { encoding: 'utf8' });
  assert.equal(control.status, 0, control.stderr);
  assert.ok(existsSync(join(marker, 'command-guardrail')), 'the marker program writes its marker when something runs it');
});

test('P9 the judge runs nothing of the candidate', () => {
  fc.assert(fc.property(fc.subarray(['hooks', 'scripts', 'bin', 'attributes'], { minLength: 1 }), fc.boolean(), (parts, weaker) => {
    const bin = minimalPath();
    const { repo, base, marker, head, gitconfig } = hostileCase(parts, weaker);
    const result = judgeInChild({ root: repo.root, base, head, today: TODAY }, bin, gitconfig);
    assert.equal(result.exitCode, 1, `${result.stdout}${result.stderr}`);
    assert.deepEqual(readdirSync(marker), [], parts.join(' '));
    cleanup();
  }), { numRuns: 6 });
});
