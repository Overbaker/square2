import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cleanupEngineTemps, engineTemp, writeTree } from '../support/engine-context.mjs';
import { alive, until } from '../support/cli-signals.mjs';

after(cleanupEngineTemps);

/** @param {string} path @returns {string} */
const url = (path) => pathToFileURL(new URL(path, import.meta.url).pathname).href;

/** The cruises that run at once: two places of the runner, at most one for each processor. */
const RUNNING = Math.min(2, Math.max(1, availableParallelism()));

const CONFIG = JSON.stringify({ forbidden: [{ name: 'no-vendor', severity: 'error', from: { path: '^src/' }, to: { path: '^pg$' } }] });

test('depcruise engine: on SIGINT the cruises are stopped, no wrapper directory is left and the process ends by the signal', { timeout: 60_000 }, async () => {
  const repo = writeTree(engineTemp(), { '.dependency-cruiser.json': CONFIG });
  const roots = Array.from({ length: 6 }, () => realpathSync(writeTree(engineTemp(), { 'src/a.ts': "import x from 'pg';\nexport const a = x;\n" })));
  const pids = join(engineTemp(), 'pids');
  mkdirSync(pids);
  const tmp = engineTemp();
  const script = `
import { check } from ${JSON.stringify(url('../../src/checks/engines/depcruise.mjs'))};
import { boundedRun } from ${JSON.stringify(url('../../src/kernel/run.mjs'))};
import { run as processRun } from ${JSON.stringify(url('../../src/base/process.mjs'))};
import { engineContext, guardrail } from ${JSON.stringify(url('../support/engine-context.mjs'))};
import { fakeRun } from ${JSON.stringify(url('../support/engine-fakes.mjs'))};
const G = guardrail('S2-DEP-NO-VENDOR', 'depcruise', {}, { scope: ['src/**'] });
const hang = 'require("node:fs").writeFileSync(require("node:path").join(process.argv[1], String(process.pid)), ""); setTimeout(() => {}, 60000)';
const inner = async (argv, opts) => (argv[0] !== 'fake-depcruise' || argv.includes('--version') ? fakeRun(argv, opts) : processRun(['node', '-e', hang, ${JSON.stringify(pids)}], { cwd: opts.cwd, timeoutMs: 120000 }));
const roots = ${JSON.stringify(roots)};
await check.checkMany(engineContext({ root: ${JSON.stringify(repo)}, repoRoot: ${JSON.stringify(repo)}, guardrails: [G], run: boundedRun(inner, 2) }), roots.map((root) => ({ root, guardrails: [G], files: async () => ['src/a.ts'] })));
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore', env: { ...process.env, TMPDIR: tmp } });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  try {
    await until(() => readdirSync(pids).length === RUNNING, 'the cruises run');
    assert.equal(readdirSync(tmp).length, 1, 'one wrapper directory for the call while it runs');
    child.kill('SIGINT');
    assert.deepEqual(await ended, { code: null, signal: 'SIGINT' });
    for (const pid of readdirSync(pids).map(Number)) await until(() => !alive(pid), `program ${pid} ended`);
    assert.equal(readdirSync(pids).length, RUNNING, 'no cruise started after the signal');
    assert.deepEqual(readdirSync(tmp), [], 'no directory is left in the temporary directory of the process');
  } finally {
    child.kill('SIGKILL');
    for (const pid of readdirSync(pids).map(Number)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
      }
    }
  }
});
