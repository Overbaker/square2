import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { BIN, TODAY } from './cli-fixture.mjs';
import { tempDir } from './model-fixture.mjs';

const REAL_GIT = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

/**
 * @param {number} pid
 * @returns {boolean} whether a process with this id still runs; an id that is no positive whole
 * number is an error (0 and negative ids name process groups)
 */
export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`no process id: ${String(pid)}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait until `ready` holds; a time out is an error.
 * @param {() => boolean} ready
 * @param {string} what
 */
export async function until(ready, what) {
  const deadline = Date.now() + 30000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * A directory with a `git` that runs the real git, except for `git worktree remove`: then it
 * writes the file `held` and waits until the file `go` exists (at most a minute) before it runs.
 * @returns {{ dir: string, held: string, go: () => void }}
 */
export function holdingGit() {
  const dir = tempDir('square2-git-wrapper-');
  const held = join(dir, 'held');
  const goFile = join(dir, 'go');
  writeFileSync(join(dir, 'git'), `#!/bin/sh
case " $* " in
  *" worktree "*"remove "*)
    : > '${held}'
    n=0
    while [ ! -e '${goFile}' ] && [ $n -lt 1200 ]; do sleep 0.05; n=$((n + 1)); done
    ;;
esac
exec '${REAL_GIT}' "$@"
`);
  chmodSync(join(dir, 'git'), 0o755);
  return { dir, held, go: () => writeFileSync(goFile, '') };
}

/**
 * Start `square2 replay --guardrail <id> --commit <commit>` with the holding git first on PATH and
 * a temporary directory of its own.
 * @param {string} root
 * @param {string} commit
 * @param {{ detached?: boolean, id?: string }} [opts] detached: a process group of its own
 */
export function heldReplay(root, commit, opts = {}) {
  const git = holdingGit();
  const tmp = tempDir('square2-held-tmp-');
  const child = spawn(process.execPath, [BIN, 'replay', '--guardrail', opts.id ?? 'S2-NO-VENDOR', '--commit', commit], {
    cwd: root,
    stdio: 'ignore',
    detached: opts.detached ?? false,
    env: { ...process.env, SQUARE2_TODAY: TODAY, TMPDIR: tmp, PATH: `${git.dir}${delimiter}${process.env.PATH ?? ''}` },
  });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  return { child, ended, git, tmp, pid: /** @type {number} */ (child.pid), temps: () => (existsSync(tmp) ? readdirSync(tmp) : []) };
}
