import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitVersion, isolatedSettings, mergeBase, mergeDrivers, mergeTree, repositoryRoot, treeBlob, treeDiff, treeEntry, treeOf, versionAtLeast } from '../../src/base/git/tree.mjs';

const dirs = /** @type {string[]} */ ([]);
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))),
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
};

/** @param {string} cwd @param {string[]} args @returns {string} */
function sh(cwd, args) {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' }).trim();
}

/** @returns {string} a new repository with one commit on main */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'square2-git-tree-'));
  dirs.push(dir);
  sh(dir, ['init', '-q', '-b', 'main']);
  put(dir, 'a.txt', 'one\ntwo\nthree\n');
  put(dir, 'odd *name:x.txt', 'odd\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'one']);
  return dir;
}

/** @param {string} dir @param {string} path @param {string} text */
function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

test('gitVersion reads the version of the git at hand, and versionAtLeast compares it', async () => {
  const v = await gitVersion(repo());
  assert.ok(Number.isInteger(v.major) && Number.isInteger(v.minor) && Number.isInteger(v.patch));
  assert.equal(versionAtLeast({ major: 2, minor: 38 }, { major: 2, minor: 38 }), true);
  assert.equal(versionAtLeast({ major: 2, minor: 37 }, { major: 2, minor: 38 }), false);
  assert.equal(versionAtLeast({ major: 3, minor: 0 }, { major: 2, minor: 38 }), true);
  assert.equal(versionAtLeast({ major: 1, minor: 99 }, { major: 2, minor: 38 }), false);
});

test('mergeTree writes the merge of two commits without touching the work tree', async () => {
  const dir = repo();
  const base = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', '-b', 'topic']);
  put(dir, 'b.txt', 'b\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'topic']);
  const topic = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', 'main']);
  put(dir, 'c.txt', 'c\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'main']);
  const main = sh(dir, ['rev-parse', 'HEAD']);
  const status = sh(dir, ['status', '--porcelain']);
  const merged = await mergeTree(dir, main, topic);
  assert.equal(merged.status, 'clean');
  const files = sh(dir, ['ls-tree', '-r', '--name-only', /** @type {any} */ (merged).tree]).split('\n');
  assert.deepEqual(files, ['a.txt', 'b.txt', 'c.txt', 'odd *name:x.txt']);
  assert.equal(sh(dir, ['status', '--porcelain']), status);
  assert.equal(sh(dir, ['rev-parse', 'HEAD']), main);
  const same = await mergeTree(dir, main, base);
  assert.deepEqual(same, { status: 'clean', tree: await treeOf(dir, main) });
});

test('mergeTree names the paths in conflict, and a refused merge gives its reason', async () => {
  const dir = repo();
  sh(dir, ['checkout', '-q', '-b', 'topic']);
  put(dir, 'a.txt', 'one\nTOPIC\nthree\n');
  sh(dir, ['commit', '-qam', 'topic']);
  const topic = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', 'main']);
  put(dir, 'a.txt', 'one\nMAIN\nthree\n');
  sh(dir, ['commit', '-qam', 'main']);
  const conflict = await mergeTree(dir, sh(dir, ['rev-parse', 'HEAD']), topic);
  assert.equal(conflict.status, 'conflict');
  assert.deepEqual(/** @type {any} */ (conflict).paths, ['a.txt']);
  sh(dir, ['checkout', '-q', '--orphan', 'other']);
  sh(dir, ['rm', '-qrf', '.']);
  put(dir, 'z.txt', 'z\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'unrelated']);
  const refused = await mergeTree(dir, sh(dir, ['rev-parse', 'HEAD']), topic);
  assert.equal(refused.status, 'refused');
  assert.match(/** @type {any} */ (refused).message, /unrelated/);
});

test('treeDiff gives mode and object of both sides, null where a path is missing', async () => {
  const dir = repo();
  const before = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['rm', '-q', 'odd *name:x.txt']);
  put(dir, 'new/b.txt', 'b\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['update-index', '--chmod=+x', 'a.txt']);
  sh(dir, ['commit', '-qm', 'two']);
  const changes = await treeDiff(dir, before, 'HEAD');
  assert.deepEqual(changes.map((c) => c.path), ['a.txt', 'new/b.txt', 'odd *name:x.txt']);
  const [a, b, odd] = changes;
  assert.equal(a?.before?.mode, '100644');
  assert.equal(a?.after?.mode, '100755');
  assert.equal(a?.before?.oid, a?.after?.oid);
  assert.match(String(a?.before?.oid), /^[0-9a-f]{40,64}$/);
  assert.equal(b?.before, null);
  assert.equal(odd?.after, null);
  assert.deepEqual(await treeDiff(dir, 'HEAD', 'HEAD'), []);
});

test('treeEntry and treeBlob read one path literally; a link or a directory is no blob text', async () => {
  const dir = repo();
  symlinkSync('a.txt', join(dir, 'link.txt'));
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'link']);
  const tree = await treeOf(dir, sh(dir, ['rev-parse', 'HEAD']));
  assert.equal(await treeBlob(dir, tree, 'odd *name:x.txt'), 'odd\n');
  assert.equal(await treeBlob(dir, 'HEAD', 'a.txt'), 'one\ntwo\nthree\n');
  assert.equal(await treeEntry(dir, 'HEAD', '*.txt'), null);
  assert.equal((await treeEntry(dir, 'HEAD', 'link.txt'))?.mode, '120000');
  assert.equal(await treeBlob(dir, 'HEAD', 'link.txt'), null);
  assert.equal(await treeBlob(dir, 'HEAD', 'missing.txt'), null);
  assert.equal(await treeEntry(dir, '--all', 'a.txt'), null);
  put(dir, 'sub/x.txt', 'x\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'dir']);
  assert.equal((await treeEntry(dir, 'HEAD', 'sub'))?.type, 'tree');
  assert.equal(await treeBlob(dir, 'HEAD', 'sub'), null);
});

/**
 * A repository where main and topic change the same file: on the same line, or on lines far apart.
 * The work tree is at topic.
 * @param {boolean} overlap
 * @returns {{ dir: string, main: string, topic: string }}
 */
function divergent(overlap) {
  const dir = repo();
  put(dir, 'f.txt', '1\n2\n3\n4\n5\n6\n7\n8\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'f']);
  sh(dir, ['checkout', '-q', '-b', 'topic']);
  put(dir, 'f.txt', overlap ? '1\n2\n3\nTOPIC\n5\n6\n7\n8\n' : '1\n2\n3\n4\n5\n6\n7\n8t\n');
  sh(dir, ['commit', '-qam', 'topic']);
  const topic = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', 'main']);
  put(dir, 'f.txt', overlap ? '1\n2\n3\nMAIN\n5\n6\n7\n8\n' : '1m\n2\n3\n4\n5\n6\n7\n8\n');
  sh(dir, ['commit', '-qam', 'main']);
  const main = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', 'topic']);
  return { dir, main, topic };
}

for (const overlap of [true, false]) {
  for (const [label, line] of [['merge=union', '* merge=union\n'], ['-merge', '* -merge\n'], ['a merge driver', '* merge=hostile\n']]) {
    for (const where of ['untracked in the work tree', 'tracked in the head']) {
      test(`mergeTree takes no attributes from the work tree: ${label}, ${where}, ${overlap ? 'a conflict' : 'a clean merge'}`, async (t) => {
        const { dir, main, topic } = divergent(overlap);
        const plain = await mergeTree(dir, main, topic);
        assert.equal(plain.status, overlap ? 'conflict' : 'clean');
        const marker = join(mkdtempSync(join(tmpdir(), 'square2-merge-marker-')), 'ran');
        dirs.push(dirname(marker));
        const home = mkdtempSync(join(tmpdir(), 'square2-merge-home-'));
        dirs.push(home);
        writeFileSync(join(home, '.gitconfig'), `[merge "hostile"]\n\tdriver = sh -c 'echo ran > ${marker}; exit 0'\n`);
        const savedHome = process.env.HOME;
        process.env.HOME = home;
        t.after(() => { process.env.HOME = savedHome; });
        put(dir, '.gitattributes', line);
        let head = topic;
        if (where === 'tracked in the head') {
          sh(dir, ['add', '.gitattributes']);
          sh(dir, ['commit', '-qm', 'attributes']);
          head = sh(dir, ['rev-parse', 'HEAD']);
        }
        const merged = await mergeTree(dir, main, head);
        assert.equal(merged.status, plain.status);
        if (where === 'untracked in the work tree') assert.deepEqual(merged, plain);
        else assert.deepEqual(/** @type {any} */ (merged).paths ?? [], /** @type {any} */ (plain).paths ?? []);
        assert.equal(existsSync(marker), false, 'the merge driver ran');
      });
    }
  }
}

test('mergeTree takes the attributes of the base tree', async () => {
  const { dir, topic } = divergent(false);
  put(dir, '.gitattributes', '* -merge\n');
  sh(dir, ['checkout', '-q', 'main']);
  sh(dir, ['add', '.gitattributes']);
  sh(dir, ['commit', '-qm', 'binary merge at the base']);
  const main = sh(dir, ['rev-parse', 'HEAD']);
  const merged = await mergeTree(dir, main, topic);
  assert.equal(merged.status, 'conflict');
});

test('mergeTree and treeDiff refuse a revision that looks like an option', async () => {
  const dir = repo();
  const head = sh(dir, ['rev-parse', 'HEAD']);
  await assert.rejects(() => mergeTree(dir, '--all', head));
  await assert.rejects(() => treeDiff(dir, '--output=x', head));
  assert.equal(existsSync(join(dir, 'x')), false);
});

/**
 * @returns {string} a new file path in a new directory, for a marker that a started program would write
 */
function markerPath() {
  const dir = mkdtempSync(join(tmpdir(), 'square2-merge-marker-'));
  dirs.push(dir);
  return join(dir, 'ran');
}

test('mergeTree fixes the default merge and renormalization', async () => {
  const { dir, main, topic } = divergent(false);
  const plain = await mergeTree(dir, main, topic);
  assert.equal(plain.status, 'clean');
  const marker = markerPath();
  sh(dir, ['config', 'merge.default', 'binary']);
  sh(dir, ['config', 'merge.renormalize', 'true']);
  sh(dir, ['checkout', '-q', 'main']);
  put(dir, '.gitattributes', '* filter=hostile\n');
  sh(dir, ['add', '.gitattributes']);
  sh(dir, ['commit', '-qm', 'a filter at the base']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['config', 'filter.hostile.clean', `sh -c 'echo ran > ${marker}; cat'`]);
  sh(dir, ['config', 'filter.hostile.smudge', `sh -c 'echo ran > ${marker}; cat'`]);
  const merged = await mergeTree(dir, base, topic);
  assert.equal(merged.status, 'clean');
  assert.equal(existsSync(marker), false, 'a filter ran during the merge');
});

test('mergeTree detects renames whatever the configuration of the clone says', async () => {
  const dir = repo();
  const base0 = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', '-b', 'topic']);
  put(dir, 'a.txt', 'one\ntwo\nthree\nfour\n');
  sh(dir, ['commit', '-qam', 'edit']);
  const topic = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', 'main']);
  sh(dir, ['mv', 'a.txt', 'moved.txt']);
  sh(dir, ['commit', '-qm', 'rename']);
  const main = sh(dir, ['rev-parse', 'HEAD']);
  void base0;
  const plain = await mergeTree(dir, main, topic);
  assert.equal(plain.status, 'clean');
  sh(dir, ['config', 'merge.renames', 'false']);
  assert.deepEqual(await mergeTree(dir, main, topic), plain);
});

test('mergeTree merges nothing when the configuration of the clone defines a merge driver, also as the default merge', async () => {
  const { dir, main, topic } = divergent(false);
  const marker = markerPath();
  sh(dir, ['config', 'merge.hostile.driver', `sh -c 'echo ran > ${marker}; exit 0'`]);
  sh(dir, ['config', 'merge.default', 'hostile']);
  assert.deepEqual(await mergeTree(dir, main, topic), { status: 'driver', names: ['hostile'] });
  assert.equal(existsSync(marker), false);
});

test('mergeTree merges nothing when a file that the configuration includes defines a merge driver', async () => {
  const { dir, main, topic } = divergent(false);
  const marker = markerPath();
  sh(dir, ['checkout', '-q', 'main']);
  put(dir, '.gitattributes', '* merge=hostile\n');
  sh(dir, ['add', '.gitattributes']);
  sh(dir, ['commit', '-qm', 'the base names a driver']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['checkout', '-q', 'topic']);
  put(dir, '.gitconfig', `[merge "hostile"]\n\tdriver = sh -c 'echo ran > ${marker}; exit 0'\n`);
  sh(dir, ['add', '.gitconfig']);
  sh(dir, ['commit', '-qm', 'the head defines it']);
  const head = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['config', 'include.path', '../.gitconfig']);
  assert.deepEqual(await mergeTree(dir, base, head), { status: 'driver', names: ['hostile'] });
  assert.equal(existsSync(marker), false);
  void main;
});

test('mergeTree reads no user configuration and no attributes file of the configuration', async (t) => {
  const { dir, main, topic } = divergent(false);
  const plain = await mergeTree(dir, main, topic);
  const marker = markerPath();
  const home = mkdtempSync(join(tmpdir(), 'square2-merge-home-'));
  dirs.push(home);
  writeFileSync(join(home, 'attributes'), '* merge=hostile\n');
  writeFileSync(join(home, '.gitconfig'), `[core]\n\tattributesFile = ${join(home, 'attributes')}\n[merge "hostile"]\n\tdriver = sh -c 'echo ran > ${marker}; exit 0'\n`);
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = savedHome; });
  assert.deepEqual(await mergeTree(dir, main, topic), plain);
  assert.equal(existsSync(marker), false, 'the driver of the user configuration ran');
  const binary = join(home, 'binary-attributes');
  writeFileSync(binary, '* -merge\n');
  sh(dir, ['config', 'core.attributesFile', binary]);
  assert.deepEqual(await mergeTree(dir, main, topic), plain);
});

test('mergeTree merges nothing for a merge driver with an empty name, which a base whose attributes say merge= would start', async () => {
  const { dir, main, topic } = divergent(false);
  const marker = markerPath();
  sh(dir, ['checkout', '-q', 'main']);
  put(dir, '.gitattributes', '* merge=\n');
  sh(dir, ['add', '.gitattributes']);
  sh(dir, ['commit', '-qm', 'an empty merge attribute']);
  const base = sh(dir, ['rev-parse', 'HEAD']);
  sh(dir, ['config', 'merge..driver', `sh -c 'echo ran > ${marker}; exit 0'`]);
  assert.deepEqual(await mergeTree(dir, base, topic), { status: 'driver', names: [''] });
  assert.equal(existsSync(marker), false);
  void main;
});

test('mergeDrivers reads each key once: a name with a space, and a value of several lines makes no false name', async () => {
  const dir = repo();
  assert.deepEqual(await mergeDrivers(dir), []);
  sh(dir, ['config', 'merge.with space.driver', 'true']);
  sh(dir, ['config', 'merge.multi.driver', 'first line\nmerge.fake.driver second line']);
  assert.deepEqual(await mergeDrivers(dir), ['multi', 'with space']);
});

test('the isolated calls name the repository as a safe directory on their command line', () => {
  assert.ok(isolatedSettings('/work/repo').includes('safe.directory=/work/repo'));
});

test('a checkout that another user owns and the user configuration marks as safe can be merged', { skip: process.getuid?.() === 0 ? false : 'only the super user can give a checkout to another user' }, async (t) => {
  const { dir, main, topic } = divergent(false);
  const plain = await mergeTree(dir, main, topic);
  const home = mkdtempSync(join(tmpdir(), 'square2-merge-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, '.gitconfig'), `[safe]\n\tdirectory = ${dir}\n`);
  const savedHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = savedHome; });
  /** @param {string} path */
  const give = (path) => {
    chownSync(path, 65534, 65534);
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      if (entry.isDirectory()) give(join(path, entry.name));
      else if (!entry.isSymbolicLink()) chownSync(join(path, entry.name), 65534, 65534);
    }
  };
  give(dir);
  assert.equal(await mergeBase(dir, main, topic) !== null, true);
  assert.deepEqual(await mergeTree(dir, main, topic), plain);
});

test('mergeBase gives a common commit, or null for unrelated histories', async (t) => {
  const dir = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = sh(dir, ['rev-parse', 'HEAD']);
  put(dir, 'b.txt', 'b\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'two']);
  const second = sh(dir, ['rev-parse', 'HEAD']);
  assert.equal(await mergeBase(dir, first, second), first);
  sh(dir, ['checkout', '-q', '--orphan', 'other']);
  sh(dir, ['rm', '-qrf', '.']);
  put(dir, 'z.txt', 'z\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'unrelated']);
  assert.equal(await mergeBase(dir, sh(dir, ['rev-parse', 'HEAD']), second), null);
});

test('repositoryRoot gives the top level of a work tree, the git directory of a bare repository, and null outside git', async (t) => {
  const dir = repo();
  mkdirSync(join(dir, 'a', 'b'), { recursive: true });
  const bare = `${dir}-bare.git`;
  const outside = mkdtempSync(join(tmpdir(), 'square2-no-repo-'));
  t.after(() => { for (const d of [dir, bare, outside]) rmSync(d, { recursive: true, force: true }); });
  sh(tmpdir(), ['clone', '-q', '--bare', dir, bare]);
  assert.equal(await repositoryRoot(join(dir, 'a', 'b')), sh(dir, ['rev-parse', '--show-toplevel']));
  assert.equal(await repositoryRoot(bare), sh(bare, ['rev-parse', '--absolute-git-dir']));
  assert.equal(await repositoryRoot(outside), null);
  assert.equal(await repositoryRoot(join(outside, 'missing')), null);
});
