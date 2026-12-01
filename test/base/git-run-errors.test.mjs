import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitError, runGit } from '../../src/base/git.mjs';

/**
 * @param {(dir: string) => Promise<void>} body
 */
async function inTemp(body) {
  const dir = mkdtempSync(join(tmpdir(), 'square2-rungit-'));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('runGit: a git that cannot be started is a GitError', async () => {
  await inTemp(async (dir) => {
    const saved = process.env.PATH;
    process.env.PATH = join(dir, 'no-programs-here');
    try {
      await assert.rejects(runGit(dir, ['--version']), (err) => err instanceof GitError && /^cannot run git: /.test(err.message) && err.exitCode === null);
    } finally {
      process.env.PATH = saved;
    }
  });
});

test('runGit: output past the limit of the runner is a GitError', async () => {
  await inTemp(async (dir) => {
    await assert.rejects(runGit(dir, ['--version'], { maxBuffer: 1 }), (err) => err instanceof GitError && /^cannot run git: /.test(err.message));
  });
});

test('runGit: an error of the tool\'s own code is not turned into a GitError', async () => {
  await inTemp(async (dir) => {
    await assert.rejects(runGit(dir, ['--version'], { timeoutMs: -1 }), (err) => err instanceof RangeError && !(err instanceof GitError) && /timeoutMs/.test(err.message));
    await assert.rejects(runGit(dir, ['--version'], { timeoutMs: /** @type {any} */ ('soon') }), (err) => err instanceof RangeError && !(err instanceof GitError));
  });
});

test('runGit: the error of a program that cannot start carries the code of the operating system', async () => {
  await inTemp(async (dir) => {
    const saved = process.env.PATH;
    process.env.PATH = join(dir, 'no-programs-here');
    try {
      await assert.rejects(runGit(dir, ['--version']), (err) => err instanceof GitError && /ENOENT/.test(err.message));
    } finally {
      process.env.PATH = saved;
    }
  });
});
