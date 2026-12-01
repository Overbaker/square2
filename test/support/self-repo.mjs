import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { REPO } from './cli-fixture.mjs';
import { git, tempDir } from './model-fixture.mjs';

/**
 * The files of this repository as they are: the tracked files that still exist and the new files
 * that git does not ignore, each a regular file.
 * @returns {string[]}
 */
export function ownFiles() {
  const listed = git(REPO, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter((p) => p !== '');
  return [...new Set(listed)].filter((p) => existsSync(join(REPO, p)) && lstatSync(join(REPO, p)).isFile()).sort();
}

/**
 * A scratch git repository with the files of this repository as they are, committed once on
 * `main`. The tool of this work tree runs on it.
 * @returns {{ root: string, base: string, edit: (path: string, change: (text: string) => string) => void, commit: (message: string) => string }}
 */
export function selfRepo() {
  const root = join(tempDir('square2-self-'), 'repo');
  mkdirSync(root);
  for (const path of ownFiles()) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    copyFileSync(join(REPO, path), join(root, path));
  }
  git(root, ['init', '--quiet']);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'the repository as it is']);
  const base = git(root, ['rev-parse', 'HEAD']);
  /** @param {string} path @param {(text: string) => string} change */
  const edit = (path, change) => {
    const before = readFileSync(join(root, path), 'utf8');
    const after = change(before);
    if (after === before) throw new Error(`the change of ${path} changes nothing`);
    writeFileSync(join(root, path), after);
  };
  /** @param {string} message */
  const commit = (message) => {
    git(root, ['add', '-A']);
    git(root, ['commit', '--quiet', '-m', message]);
    return git(root, ['rev-parse', 'HEAD']);
  };
  return { root, base, edit, commit };
}
