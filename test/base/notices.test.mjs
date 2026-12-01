import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { noticeLines, pathLabels, withoutPaths } from '../../src/base/notices.mjs';

/** @type {Array<[string, string]>} */
const SRV = [['/srv/a', '.']];

test('only the exact shape that Node prints before an error is left out; a location line of another program stays', () => {
  assert.deepEqual(noticeLines('error: bad config at\n/srv/a/conf.toml:12', []), ['error: bad config at', '/srv/a/conf.toml:12']);
  assert.deepEqual(noticeLines('/srv/a/conf.toml:12\nerror: bad config\nunknown key\n  ^^^\nmore', []), ['/srv/a/conf.toml:12', 'error: bad config', 'unknown key', '  ^^^', 'more']);
  assert.deepEqual(noticeLines('/srv/a/x.mjs:3\nthrow new Error("x");\n^\n\nError: x\n    at /srv/a/x.mjs:3:7\n\nNode.js v22.0.0', []), ['Error: x']);
});

test('a Node program that throws: the error line is a notice; the location, source and pointer lines before it are not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'square2-crash-'));
  try {
    writeFileSync(join(dir, 'crash.mjs'), "const value = 1;\nthrow new Error('boom ' + value);\n");
    const r = spawnSync(process.execPath, [join(dir, 'crash.mjs')], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    const printed = r.stderr.split('\n');
    const at = printed.findIndex((l) => l.startsWith('Error: boom 1'));
    assert.ok(at >= 4 && /crash\.mjs:2$/.test(printed[at - 4] ?? '') && /\^/.test(printed[at - 2] ?? ''), r.stderr);
    assert.deepEqual(noticeLines(r.stderr, [dir]), ['Error: boom 1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withoutPaths: a root inside a longer name stays; a file URL of a root loses its prefix with it', () => {
  assert.equal(withoutPaths('x/srv/a/y and /srv/ab and /srv/a/c', SRV), 'x/srv/a/y and /srv/ab and ./c');
  assert.equal(withoutPaths('at file:///srv/a/x.js:1 (file:///srv/a)', SRV), 'at ./x.js:1 (.)');
  const labels = pathLabels([]);
  assert.equal(withoutPaths(`file://${join(realpathSync(tmpdir()), 'x.js')}:2`, labels), '<tmp>/x.js:2');
  assert.equal(withoutPaths(`file://${join(homedir(), 'y.js')}:3`, labels), '~/y.js:3');
});

test('a root reached through a symbolic link: the program prints the real path, the notice shows .', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'square2-link-root-')));
  try {
    const real = join(dir, 'real');
    mkdirSync(real);
    const link = join(dir, 'link');
    symlinkSync(real, link);
    assert.deepEqual(noticeLines(`error in ${real}/src/a.ts`, [link]), ['error in ./src/a.ts']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only the shape of a stack frame of Node is left out; other indented lines that start with at stay', () => {
  assert.deepEqual(noticeLines('error: the schema is invalid\n  at line 3: unexpected token\n  at least one file failed', []), ['error: the schema is invalid', '  at line 3: unexpected token', '  at least one file failed']);
  const frames = [
    '    at main (file:///srv/a/x.mjs:3:7)',
    '    at file:///srv/a/x.mjs:3:7',
    '    at async main (file:///srv/a/x.mjs:3:7)',
    '    at async file:///srv/a/x.mjs:3:7',
    '    at ModuleJob.run (node:internal/modules/esm/module_job:271:25)',
    '    at Array.map (native)',
    '    at eval (<anonymous>)',
  ];
  assert.deepEqual(noticeLines(['Error: x', ...frames, 'done'].join('\n'), []), ['Error: x', 'done']);
});
