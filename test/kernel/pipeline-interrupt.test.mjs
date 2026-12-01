import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { programSpec } from '../support/pipeline-programs.mjs';
import { TODAY, cleanup, pipelineRepo } from '../support/pipeline-repo.mjs';
import { tempDir } from '../support/model-fixture.mjs';

after(cleanup);

/** @param {string} path @returns {string} */
const url = (path) => pathToFileURL(new URL(path, import.meta.url).pathname).href;

/** @param {() => boolean} ready */
async function until(ready) {
  const deadline = Date.now() + 30000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('check: a signal during the self-test lets no later phase start, also while another guard keeps the process alive', { timeout: 60_000 }, async () => {
  const spec = programSpec(1, 1);
  const repo = pipelineRepo({ guardrails: spec.guardrails, registries: spec.registries, files: { ...spec.files, 'flag.txt': 'x\n' } });
  const dir = tempDir('square2-halted-');
  const calls = join(dir, 'calls');
  mkdirSync(calls);
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp);
  const script = `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { onInterrupt } from ${JSON.stringify(url('../../src/base/process.mjs'))};
import { runCheck } from ${JSON.stringify(url('../../src/kernel/run.mjs'))};
const calls = ${JSON.stringify(calls)};
let n = 0;
onInterrupt(() => new Promise((resolve) => setTimeout(resolve, 1500)));
const run = async (argv) => {
  writeFileSync(join(calls, String(++n).padStart(3, '0')), JSON.stringify(argv));
  if (argv[1] === 'scripts/flag.mjs') {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const hit = existsSync(join(argv[2], 'flag.txt'));
    return { code: 0, signal: null, stdout: hit ? JSON.stringify({ path: 'flag.txt', subject: 'flag' }) + '\\n' : '', stderr: '' };
  }
  return { code: 0, signal: null, stdout: '', stderr: '' };
};
await runCheck({ root: ${JSON.stringify(repo.root)}, today: ${JSON.stringify(TODAY)}, run, concurrency: 4 });
writeFileSync(join(calls, 'finished'), '');
`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore', env: { ...process.env, TMPDIR: tmp } });
  /** @type {Promise<{ code: number | null, signal: NodeJS.Signals | null }>} */
  const ended = new Promise((resolve) => { child.on('exit', (code, signal) => resolve({ code, signal })); });
  try {
    await until(() => readdirSync(calls).length > 0);
    child.kill('SIGINT');
    assert.deepEqual(await ended, { code: null, signal: 'SIGINT' });
    const started = readdirSync(calls).sort().map((f) => (f === 'finished' ? f : JSON.parse(readFileSync(join(calls, f), 'utf8'))));
    const onTree = started.filter((a) => Array.isArray(a) && (a[2] === repo.root || /gen\/g\d\.mjs$/.test(String(a[1]))));
    assert.deepEqual(onTree, [], 'no program of RUN started');
    assert.ok(!started.includes('finished'));
    assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith('square2-registries-')), [], 'the registry check never made its directory');
  } finally {
    child.kill('SIGKILL');
    await ended;
  }
});
