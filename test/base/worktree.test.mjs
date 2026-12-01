import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { devNull } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { GitError, git } from '../../src/base/git.mjs';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { WORKTREE_LABEL, addWorktree, hidePaths, replacePath, commitsSince, mirrorNodeModules, removeTree, removeWorktree, resolveCommit, stageForce, withTemporaryWorktree } from '../../src/base/git/worktree.mjs';
import { cleanup, createRepo, tempDir } from '../support/model-fixture.mjs';
import { osError } from '../support/learn-fixture.mjs';

after(cleanup);

function twoCommits() {
  const repo = createRepo();
  const c0 = repo.git(['rev-parse', 'HEAD']);
  repo.put('src/b.ts', 'export const b = 1;\n');
  const c1 = repo.commit('second');
  return { repo, c0, c1 };
}

/** @param {{ git: (args: string[]) => string }} repo */
function state(repo) {
  return [repo.git(['status', '--porcelain=v2', '--untracked-files=all', '--ignored']), repo.git(['ls-files', '-s']), repo.git(['worktree', 'list', '--porcelain'])];
}

test('resolveCommit gives the full id or null; an option-like revision is null', async () => {
  const { repo, c0, c1 } = twoCommits();
  assert.equal(await resolveCommit(repo.root, 'HEAD'), c1);
  assert.equal(await resolveCommit(repo.root, c0.slice(0, 10)), c0);
  assert.equal(await resolveCommit(repo.root, 'deadbeef'), null);
  assert.equal(await resolveCommit(repo.root, '--all'), null);
  assert.equal(await resolveCommit(repo.root, ''), null);
});

test('commitsSince lists the history of HEAD in the window, oldest first', async () => {
  const { repo, c0, c1 } = twoCommits();
  const now = Date.now();
  assert.deepEqual(await commitsSince(repo.root, new Date(now - 86_400_000), new Date(now + 86_400_000)), [c0, c1]);
  assert.deepEqual(await commitsSince(repo.root, new Date(now - 2 * 86_400_000), new Date(now - 86_400_000)), []);
});

test('a temporary worktree checks out commits outside the repository and is removed after the body', async () => {
  const { repo, c0, c1 } = twoCommits();
  repo.put('src/app.ts', 'export const app = 2;\n');
  const before = state(repo);
  /** @type {string} */
  let seen = '';
  const out = await withTemporaryWorktree(repo.root, c1, async (tree, checkout) => {
    seen = tree;
    assert.ok(!tree.startsWith(repo.root));
    assert.equal(existsSync(join(tree, 'src', 'b.ts')), true);
    writeFileSync(join(tree, 'junk.txt'), 'x\n');
    writeFileSync(join(tree, 'staged.txt'), 'x\n');
    await stageForce(tree, ['staged.txt']);
    await checkout(c0);
    assert.equal(existsSync(join(tree, 'src', 'b.ts')), false);
    assert.equal(existsSync(join(tree, 'junk.txt')), false, 'untracked files are cleaned');
    assert.equal(existsSync(join(tree, 'staged.txt')), false, 'staged files are dropped');
    assert.equal(readFileSync(join(tree, 'src', 'app.ts'), 'utf8'), 'export const app = 1;\n', 'the commit, not the work tree');
    return 'done';
  });
  assert.equal(out, 'done');
  assert.equal(existsSync(seen), false);
  assert.deepEqual(state(repo), before);
});

test('the worktree is removed when the body throws, and the error goes on', async () => {
  const { repo, c1 } = twoCommits();
  const before = state(repo);
  /** @type {string} */
  let seen = '';
  await assert.rejects(withTemporaryWorktree(repo.root, c1, async (tree) => {
    seen = tree;
    throw new RangeError('stop');
  }), RangeError);
  assert.equal(existsSync(seen), false);
  assert.deepEqual(state(repo), before);
  await assert.rejects(withTemporaryWorktree(repo.root, 'f'.repeat(40), async () => 1), GitError);
  assert.deepEqual(state(repo), before);
});

test('stageForce stages an ignored file in the worktree index only', async () => {
  const { repo, c1 } = twoCommits();
  repo.put('.gitignore', 'ignored/\n');
  const c2 = repo.commit('ignore');
  const before = state(repo);
  await withTemporaryWorktree(repo.root, c2, async (tree) => {
    mkdirSync(join(tree, 'ignored'));
    writeFileSync(join(tree, 'ignored', 'a.txt'), 'a\n');
    await stageForce(tree, ['ignored/a.txt']);
    assert.match(await git(tree, ['ls-files', '--', 'ignored']), /ignored\/a\.txt/);
  });
  assert.deepEqual(state(repo), before);
  assert.notEqual(c1, c2);
});

test('mirrorNodeModules links the dependencies of the main checkout into the worktree', async () => {
  const { repo, c1 } = twoCommits();
  repo.put('.gitignore', 'node_modules/\n');
  repo.put('package.json', '{}\n');
  const c2 = repo.commit('package');
  mkdirSync(join(repo.root, 'node_modules', '@scope', 'pkg'), { recursive: true });
  mkdirSync(join(repo.root, 'node_modules', 'plain'), { recursive: true });
  const before = state(repo);
  await withTemporaryWorktree(repo.root, c2, async (tree) => {
    assert.equal(lstatSync(join(tree, 'node_modules', 'plain')).isSymbolicLink(), true);
    assert.equal(lstatSync(join(tree, 'node_modules', '@scope')).isDirectory(), true);
    assert.equal(lstatSync(join(tree, 'node_modules', '@scope', 'pkg')).isSymbolicLink(), true);
    assert.equal(await mirrorNodeModules(repo.root, tree), 0, 'an existing mirror is kept');
  }, { mirror: true });
  await withTemporaryWorktree(repo.root, c2, async (tree) => {
    assert.equal(existsSync(join(tree, 'node_modules')), false);
  }, { mirror: false });
  assert.deepEqual(state(repo), before);
  assert.notEqual(c1, c2);
});

test('removeWorktree removes a directory whose name starts with "-", with its worktree entry', async () => {
  const { repo, c1 } = twoCommits();
  const before = state(repo);
  const parent = tempDir('square2-dash-');
  const dir = join(parent, '-tree');
  await addWorktree(repo.root, dir, c1);
  assert.equal(existsSync(join(dir, 'src', 'b.ts')), true);
  await removeWorktree(repo.root, dir);
  assert.equal(existsSync(dir), false);
  assert.deepEqual(state(repo), before);
});

test('a node_modules of the checkout that is a regular file is not linked, and nothing fails', async () => {
  const { repo, c1 } = twoCommits();
  repo.put('.gitignore', 'node_modules\n');
  const c2 = repo.commit('ignore');
  writeFileSync(join(repo.root, 'node_modules'), 'not a directory\n');
  await withTemporaryWorktree(repo.root, c2, async (tree) => {
    assert.equal(existsSync(join(tree, 'node_modules')), false);
  }, { mirror: true });
  assert.notEqual(c1, c2);
});

test('without the option nothing of node_modules is linked', async () => {
  const { repo } = twoCommits();
  repo.put('.gitignore', 'node_modules/\n');
  repo.put('package.json', '{}\n');
  const c2 = repo.commit('package');
  mkdirSync(join(repo.root, 'node_modules', 'plain'), { recursive: true });
  await withTemporaryWorktree(repo.root, c2, async (tree) => {
    assert.equal(existsSync(join(tree, 'node_modules')), false);
  });
});

test('a GitError or ToolError that leaves the worktree shows <replay worktree>, not the temporary directory', async () => {
  const { repo, c1 } = twoCommits();
  /** @type {string} */
  let seen = '';
  const gitErr = await withTemporaryWorktree(repo.root, c1, async (tree) => {
    seen = tree;
    await git(tree, ['ls-files', '--error-unmatch', '--', join(tree, 'missing.txt')]);
  }).then(() => null, (err) => err);
  assert.ok(gitErr instanceof GitError);
  assert.ok(seen !== '' && !gitErr.message.includes(seen) && !gitErr.stderr.includes(seen), gitErr.message);
  assert.match(gitErr.message, new RegExp(`${WORKTREE_LABEL.replace(/[<>]/g, '.')}`));
  const toolErr = await withTemporaryWorktree(repo.root, c1, async (tree) => {
    throw new ToolError('S2-TOOL', `cannot read ${tree}/x`, `look at ${tree}`);
  }).then(() => null, (err) => err);
  assert.ok(toolErr instanceof ToolError);
  assert.ok(!toolErr.line.includes(tmpdir()), toolErr.line);
  assert.match(toolErr.line, /cannot read <replay worktree>\/x/);
});

test('a temporary directory inside the repository is [S2-TOOL] before anything is made', async (t) => {
  const { repo, c1 } = twoCommits();
  const saved = process.env.TMPDIR;
  t.after(() => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  });
  const inside = join(repo.root, 'scratch');
  mkdirSync(inside);
  process.env.TMPDIR = inside;
  let ran = false;
  await assert.rejects(withTemporaryWorktree(repo.root, c1, async () => { ran = true; }), (/** @type {unknown} */ err) => err instanceof ToolError && err.code === 'S2-TOOL' && /lies inside the repository/.test(err.message));
  assert.equal(ran, false);
  assert.deepEqual(readdirSync(inside), []);
});

test('commitsSince walks the first parents only', async () => {
  const { repo, c0, c1 } = twoCommits();
  repo.git(['checkout', '-q', '-b', 'side', c0]);
  repo.put('docs/side.md', 'side\n');
  const side = repo.commit('side');
  repo.git(['checkout', '-q', 'main']);
  repo.git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'merge', '-q', '--no-ff', '-m', 'merge', 'side']);
  const merge = repo.git(['rev-parse', 'HEAD']);
  const now = Date.now();
  const listed = await commitsSince(repo.root, new Date(now - 86_400_000), new Date(now + 86_400_000));
  assert.deepEqual(listed, [c0, c1, merge]);
  assert.ok(!listed.includes(side));
});

/**
 * A committed checkout with a package.json and an ignored node_modules.
 */
function packageRepo() {
  const { repo } = twoCommits();
  repo.put('.gitignore', 'node_modules\n');
  repo.put('package.json', '{}\n');
  const head = repo.commit('package');
  return { repo, head };
}

test('a node_modules of the checkout that is a link is not mirrored', async () => {
  const { repo, head } = packageRepo();
  const elsewhere = tempDir('square2-elsewhere-');
  mkdirSync(join(elsewhere, 'evil'));
  symlinkSync(elsewhere, join(repo.root, 'node_modules'));
  await withTemporaryWorktree(repo.root, head, async (tree) => {
    assert.equal(existsSync(join(tree, 'node_modules')), false);
  }, { mirror: true });
});

test('a link inside node_modules is linked only to a target inside the checkout', async () => {
  const { repo, head } = packageRepo();
  const elsewhere = tempDir('square2-elsewhere-');
  mkdirSync(join(elsewhere, 'evil'));
  const nm = join(repo.root, 'node_modules');
  mkdirSync(join(nm, '.store', 'foo', 'node_modules', 'foo'), { recursive: true });
  writeFileSync(join(nm, '.store', 'foo', 'node_modules', 'foo', 'index.js'), 'export {};\n');
  symlinkSync('.store/foo/node_modules/foo', join(nm, 'foo'));
  symlinkSync(join(elsewhere, 'evil'), join(nm, 'absolute-out'));
  symlinkSync(relative(nm, join(elsewhere, 'evil')), join(nm, 'relative-out'));
  mkdirSync(join(nm, '@scope'));
  symlinkSync('../../../outside-of-everything', join(nm, '@scope', 'gone'));
  await withTemporaryWorktree(repo.root, head, async (tree) => {
    const mirrored = join(tree, 'node_modules');
    assert.equal(realpathSync(join(mirrored, 'foo')), realpathSync(join(nm, '.store', 'foo', 'node_modules', 'foo')));
    assert.equal(existsSync(join(mirrored, 'foo', 'index.js')), true);
    assert.equal(existsSync(join(mirrored, 'absolute-out')), false);
    assert.equal(existsSync(join(mirrored, 'relative-out')), false);
    assert.equal(lstatExists(join(mirrored, 'relative-out')), false, 'not even a broken link');
    assert.equal(lstatExists(join(mirrored, '@scope', 'gone')), false);
  }, { mirror: true });
});

/** @param {string} p */
function lstatExists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

test('a directory of mode 0555 left by the body is removed, and the result stays', async () => {
  const { repo, c1 } = twoCommits();
  /** @type {string} */
  let seen = '';
  /** @type {string[]} */
  const notices = [];
  const out = await withTemporaryWorktree(repo.root, c1, async (tree) => {
    seen = tree;
    mkdirSync(join(tree, 'locked'));
    writeFileSync(join(tree, 'locked', 'file.txt'), 'x\n');
    chmodSync(join(tree, 'locked'), 0o555);
    return 'result';
  }, { notice: (l) => notices.push(l) });
  assert.equal(out, 'result');
  assert.equal(existsSync(seen), false);
  assert.deepEqual(notices, []);
});

test('a removal that fails once is tried again after the directories are made writable', async () => {
  const { repo, c1 } = twoCommits();
  let calls = 0;
  /** @type {string[]} */
  const notices = [];
  /** @param {string} dir */
  const remove = (dir) => {
    calls++;
    if (calls === 1) throw osError('EACCES');
    rmSync(dir, { recursive: true, force: true });
  };
  assert.equal(await withTemporaryWorktree(repo.root, c1, async () => 7, { remove, notice: (l) => notices.push(l) }), 7);
  assert.equal(calls, 2);
  assert.deepEqual(notices, []);
});

test('a removal that keeps failing never replaces the result or the error of the body; one notice without the path', async () => {
  const { repo, c1 } = twoCommits();
  /** @type {string[]} */
  const left = [];
  /** @type {string[]} */
  const notices = [];
  /** @param {string} dir */
  const remove = (dir) => {
    if (!left.includes(dir)) left.push(dir);
    throw osError('EACCES');
  };
  try {
    assert.equal(await withTemporaryWorktree(repo.root, c1, async () => 'kept', { remove, notice: (l) => notices.push(l) }), 'kept');
    await assert.rejects(withTemporaryWorktree(repo.root, c1, async () => { throw new RangeError('the body'); }, { remove, notice: (l) => notices.push(l) }), RangeError);
    assert.equal(notices.length, 2);
    for (const line of notices) {
      assert.match(line, /^notice: a temporary directory of the replay could not be removed \(EACCES\)/);
      for (const dir of left) assert.ok(!line.includes(dir), line);
      assert.ok(!line.includes(tmpdir()), line);
    }
  } finally {
    for (const dir of left) rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
});

test('removeTree reports the code of what it could not remove', () => {
  const dir = tempDir('square2-remove-');
  assert.equal(removeTree(dir, () => { throw osError('EBUSY'); }), 'EBUSY');
  assert.equal(removeTree(dir), null);
  assert.equal(existsSync(dir), false);
});

test('a package directory of the checkout that is a link to elsewhere gets no mirror', async () => {
  const { repo } = twoCommits();
  repo.put('.gitignore', 'node_modules\n');
  repo.put('packages/x/package.json', '{}\n');
  const head = repo.commit('a package');
  const elsewhere = tempDir('square2-elsewhere-');
  mkdirSync(join(elsewhere, 'node_modules', 'evil'), { recursive: true });
  rmSync(join(repo.root, 'packages', 'x'), { recursive: true });
  symlinkSync(elsewhere, join(repo.root, 'packages', 'x'));
  await withTemporaryWorktree(repo.root, head, async (tree) => {
    assert.equal(lstatExists(join(tree, 'packages', 'x', 'node_modules')), false);
  }, { mirror: true });
});

test('the second try of a removal finds every directory writable', async () => {
  const { repo, c1 } = twoCommits();
  let calls = 0;
  /** @type {string[]} */
  const notices = [];
  /** @param {string} dir */
  const remove = (dir) => {
    calls++;
    /** @type {string[]} */
    const stack = [dir];
    while (stack.length > 0) {
      const at = /** @type {string} */ (stack.pop());
      const st = lstatSync(at);
      if (!st.isDirectory()) continue;
      if ((st.mode & 0o200) === 0) throw osError('EACCES');
      for (const name of readdirSync(at)) stack.push(join(at, name));
    }
    rmSync(dir, { recursive: true, force: true });
  };
  const out = await withTemporaryWorktree(repo.root, c1, async (tree) => {
    const locked = join(tree, '..', 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'file.txt'), 'x\n');
    chmodSync(locked, 0o555);
    return 'done';
  }, { remove, notice: (l) => notices.push(l) });
  assert.equal(out, 'done');
  assert.equal(calls, 2);
  assert.deepEqual(notices, []);
});

test('a link of node_modules to a package of the workspace points into the worktree, at the old code', async () => {
  const { repo } = twoCommits();
  repo.put('.gitignore', 'node_modules\n');
  repo.put('package.json', '{}\n');
  repo.put('packages/b/package.json', '{"name": "@s/b"}\n');
  repo.put('packages/b/index.js', 'export const version = "old";\n');
  const old = repo.commit('the old package');
  repo.put('packages/b/index.js', 'export const version = "new";\n');
  repo.commit('the new package');
  mkdirSync(join(repo.root, 'node_modules', '@s'), { recursive: true });
  symlinkSync('../../packages/b', join(repo.root, 'node_modules', '@s', 'b'));
  await withTemporaryWorktree(repo.root, old, async (tree) => {
    const resolved = realpathSync(join(tree, 'node_modules', '@s', 'b', 'index.js'));
    assert.equal(resolved, join(realpathSync(tree), 'packages', 'b', 'index.js'));
    assert.equal(readFileSync(resolved, 'utf8'), 'export const version = "old";\n');
  }, { mirror: true });
});

test('replacePath replaces a whole path only', () => {
  assert.equal(replacePath('packages/x/src/a.ts and /src/b, "/src" file:///src/c /src:1 /srcx (/src) /src', '/src', '<root>'), 'packages/x/src/a.ts and <root>/b, "<root>" file://<root>/c <root>:1 /srcx (<root>) <root>');
  assert.equal(hidePaths('x=/t/tree/a', ['/t/tree']), `x=${WORKTREE_LABEL}/a`);
  assert.equal(hidePaths('lib/t/tree/a', ['/t/tree']), 'lib/t/tree/a');
});

test('a removal option that is no function, throws something else or does nothing gives the notice and keeps the result', async () => {
  const { repo, c1 } = twoCommits();
  /** @type {Array<(dir: string) => void>} */
  const removers = [
    /** @type {any} */ (42),
    () => { throw new TypeError('not an error of the system'); },
    () => {},
  ];
  for (const remove of removers) {
    /** @type {string[]} */
    const notices = [];
    /** @type {string} */
    let seen = '';
    const out = await withTemporaryWorktree(repo.root, c1, async (tree) => {
      seen = tree;
      return 'kept';
    }, { remove, notice: (l) => notices.push(l) });
    assert.equal(out, 'kept');
    assert.equal(notices.length, 1, String(remove));
    assert.match(notices[0] ?? '', /^notice: a temporary directory of the replay could not be removed/);
    rmSync(dirname(seen), { recursive: true, force: true });
  }
  /** @type {string} */
  let thrown = '';
  const err = await withTemporaryWorktree(repo.root, c1, async (tree) => {
    thrown = tree;
    throw new RangeError('the body');
  }, { remove: /** @type {any} */ ('no function') }).then(() => null, (e) => e);
  assert.ok(err instanceof RangeError);
  rmSync(dirname(thrown), { recursive: true, force: true });
  assert.equal(repo.git(['worktree', 'list']).split('\n').length, 1);
});

test('mirrorNodeModules mirrors the root and a nested package, links workspace packages into the worktree and leaves the worktree clean', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'square2-mirror-ws-')));
  const dir = join(base, 'repo');
  const tree = join(base, 'tree');
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull };
  const sh = (/** @type {string} */ cwd, /** @type {string[]} */ args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
  try {
    const files = {
      '.gitignore': 'node_modules/\n',
      'package.json': '{ "name": "root", "private": true }\n',
      'packages/lib/package.json': '{ "name": "@w/lib", "version": "1.0.0", "main": "index.js" }\n',
      'packages/lib/index.js': 'module.exports = 1;\n',
      'apps/a/package.json': '{ "name": "a", "private": true }\n',
      'apps/a/src/x.js': 'module.exports = 0;\n',
    };
    for (const [p, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
    mkdirSync(join(dir, 'apps', 'a', 'node_modules', '@w'), { recursive: true });
    symlinkSync('../../../../packages/lib', join(dir, 'apps', 'a', 'node_modules', '@w', 'lib'));
    mkdirSync(join(dir, 'node_modules', '.pnpm', 'pkg@1'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', '.pnpm', 'pkg@1', 'index.js'), '');
    sh(dir, ['init', '--quiet']);
    sh(dir, ['add', '-A']);
    sh(dir, ['commit', '--quiet', '--no-verify', '-m', 'c0']);
    sh(dir, ['worktree', 'add', '--detach', '--quiet', tree, 'HEAD']);
    try {
      assert.equal(await mirrorNodeModules(dir, tree), 2);
      assert.equal(realpathSync(join(tree, 'apps', 'a', 'node_modules', '@w', 'lib')), realpathSync(join(tree, 'packages', 'lib')));
      assert.equal(realpathSync(join(tree, 'node_modules', '.pnpm')), realpathSync(join(dir, 'node_modules', '.pnpm')));
      assert.equal(sh(tree, ['status', '--porcelain']), '');
      const exclude = join(dir, '.git', 'info', 'exclude');
      assert.equal(existsSync(exclude) && readFileSync(exclude, 'utf8').includes('node_modules'), false);
    } finally {
      sh(dir, ['worktree', 'remove', '--force', tree]);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
