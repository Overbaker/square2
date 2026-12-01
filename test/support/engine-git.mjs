import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * Put a `git` first on PATH that runs the real git, except for the calls whose arguments hold
 * `word`: after the first `skip` of them, each prints `fatal: simulated failure in <its working
 * directory>` on standard error and exits 128. `calls` counts the calls that held `word`; `restore`
 * puts PATH back and removes the directory.
 * @param {string} word
 * @param {number} [skip]
 * @returns {{ calls: () => number, restore: () => void }}
 */
export function failingGit(word, skip = 0) {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  if (real === '') throw new Error('git is not on PATH');
  const dir = mkdtempSync(join(tmpdir(), 'square2-fake-git-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const script = [
    '#!/bin/sh',
    `count_file='${join(dir, 'count')}'`,
    'case " $* " in',
    `  *" ${word} "*)`,
    '    n=$(cat "$count_file" 2>/dev/null || echo 0)',
    '    n=$((n + 1))',
    '    echo "$n" > "$count_file"',
    `    if [ "$n" -gt ${skip} ]; then echo "fatal: simulated failure in $PWD" >&2; exit 128; fi`,
    '    ;;',
    'esac',
    `exec '${real}' "$@"`,
    '',
  ].join('\n');
  writeFileSync(join(bin, 'git'), script);
  chmodSync(join(bin, 'git'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${saved ?? ''}`;
  return {
    calls: () => {
      try {
        return Number(readFileSync(join(dir, 'count'), 'utf8').trim());
      } catch {
        return 0;
      }
    },
    restore: () => {
      process.env.PATH = saved;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
