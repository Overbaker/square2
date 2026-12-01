import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, TODAY } from '../support/cli-fixture.mjs';
import { alive, until } from '../support/cli-signals.mjs';
import { ENGINE_ID, cleanup, tempDir, engineGuardrail } from '../support/model-fixture.mjs';
import { REGISTRY } from '../support/registry-fixture.mjs';
import { itemsRegistry, pipelineRepo } from '../support/pipeline-repo.mjs';
import { builtin } from '../support/repo-fixture.mjs';

after(cleanup);

/**
 * A program that prints a version for `--version`; else it writes its process id below build/pids
 * of the repository and waits a minute.
 * @param {number} up how many directories its own directory lies below the repository
 * @returns {string}
 */
function hang(up) {
  return `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
if (process.argv.includes('--version')) {
  console.log('0.0.0-stand-in');
  process.exit(0);
}
const pids = join(dirname(fileURLToPath(import.meta.url)), ${JSON.stringify(Array(up).fill('..').join('/') || '.')}, 'build', 'pids');
mkdirSync(pids, { recursive: true });
writeFileSync(join(pids, String(process.pid)), '');
setTimeout(() => {}, 60000);
`;
}

/**
 * Start `square2 check` in the repository with a temporary directory of its own, wait until a
 * program of it has written its id, send SIGINT, and return what is left.
 * @param {string} root
 */
async function interrupted(root) {
  const tmp = tempDir('square2-check-tmp-');
  const pids = join(root, 'build', 'pids');
  const child = spawn(process.execPath, [BIN, 'check'], { cwd: root, stdio: 'ignore', env: { ...process.env, SQUARE2_TODAY: TODAY, TMPDIR: tmp } });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  /** @returns {number[]} */
  const started = () => (existsSync(pids) ? readdirSync(pids).map(Number) : []);
  try {
    await until(() => started().length > 0, 'a program of check runs');
    const during = readdirSync(tmp);
    child.kill('SIGINT');
    const end = await ended;
    for (const pid of started()) await until(() => !alive(pid), `program ${pid} ended`);
    return { end, during, temps: readdirSync(tmp), programs: started().length };
  } finally {
    child.kill('SIGKILL');
    for (const pid of started()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
      }
    }
  }
}

test('check: SIGINT during a prepare command stops it, leaves no temporary directory and ends by the signal', { timeout: 60_000 }, async () => {
  const repo = pipelineRepo({
    guardrails: [builtin(REGISTRY)],
    registries: [itemsRegistry('reg-items', { prepare: ['node', 'scripts/hang.mjs'] })],
    files: { '.gitignore': '/build/\n', 'scripts/hang.mjs': hang(1) },
  });
  const left = await interrupted(repo.root);
  assert.deepEqual(left.end, { code: null, signal: 'SIGINT' });
  assert.equal(left.programs, 1);
  assert.deepEqual(left.temps, []);
});

test('check: SIGINT during a cruise stops it, leaves no temporary directory and ends by the signal', { timeout: 60_000 }, async () => {
  const repo = pipelineRepo({
    guardrails: [{ ...engineGuardrail(), check: { engine: 'depcruise' } }],
    registries: [],
    files: {
      '.gitignore': '/build/\n/node_modules/\n',
      '.dependency-cruiser.json': JSON.stringify({ forbidden: [{ name: 'no-vendor', severity: 'error', from: { path: '^src/' }, to: { path: '^vendor$' } }] }),
      'node_modules/dependency-cruiser/package.json': JSON.stringify({ name: 'dependency-cruiser', bin: { depcruise: 'bin/stand-in.mjs' } }),
      'node_modules/dependency-cruiser/bin/stand-in.mjs': hang(3),
      [`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`]: "import v from 'vendor';\nexport const a = v;\n",
      [`.square2/fixtures/${ENGINE_ID}/good/src/a.ts`]: 'export const a = 1;\n',
    },
  });
  const left = await interrupted(repo.root);
  assert.deepEqual(left.end, { code: null, signal: 'SIGINT' });
  assert.ok(left.programs >= 1);
  assert.deepEqual(left.temps, []);
});

test('check: SIGINT while a generator runs stops it, leaves no square2-registries directory and ends by the signal', { timeout: 60_000 }, async () => {
  const repo = pipelineRepo({
    guardrails: [builtin(REGISTRY)],
    registries: [itemsRegistry('reg-items', { generator: { argv: ['node', 'scripts/hang.mjs', '{out}'] } })],
    files: { '.gitignore': '/build/\n', 'scripts/hang.mjs': hang(1) },
  });
  const left = await interrupted(repo.root);
  assert.deepEqual(left.end, { code: null, signal: 'SIGINT' });
  assert.equal(left.programs, 1);
  assert.equal(left.during.filter((n) => n.startsWith('square2-registries-')).length, 1, 'the base directory of the registries existed while the generator ran');
  assert.deepEqual(left.temps.filter((n) => n.startsWith('square2-registries-')), []);
  assert.deepEqual(left.temps, []);
});
