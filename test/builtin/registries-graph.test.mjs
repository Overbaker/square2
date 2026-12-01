import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { availableParallelism } from 'node:os';
import fc from 'fast-check';
import { tempDir } from '../support/model-fixture.mjs';
import { cleanup } from '../support/repo-fixture.mjs';
import { registry, registryRepo, runCheck } from '../support/registry-fixture.mjs';

after(cleanup);

const MEET = `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
const [name, other, sync, out] = process.argv.slice(2);
writeFileSync(sync + '/' + name + '-started', '');
const until = Date.now() + 10000;
while (!existsSync(sync + '/' + other + '-started')) {
  if (Date.now() > until) process.exit(9);
  await new Promise((r) => setTimeout(r, 20));
}
mkdirSync(out + '/' + name, { recursive: true });
writeFileSync(out + '/' + name + '/met.txt', 'met\\n');
`;

const PRODUCE = `import { mkdirSync, writeFileSync } from 'node:fs';
const [sync, out] = process.argv.slice(2);
mkdirSync(out + '/p', { recursive: true });
writeFileSync(out + '/p/one.txt', 'one\\n');
await new Promise((r) => setTimeout(r, 300));
writeFileSync(out + '/p/two.txt', 'two\\n');
writeFileSync(sync + '/producer-ended', '');
`;

const CONSUME = `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
const [dir, sync, out] = process.argv.slice(2);
const ended = existsSync(sync + '/producer-ended');
const fresh = existsSync(out + '/p/one.txt') && existsSync(out + '/p/two.txt');
const unrelated = existsSync(out + '/o/x.txt');
mkdirSync(out + '/' + dir, { recursive: true });
writeFileSync(out + '/' + dir + '/seen.txt', ended + ' ' + fresh + ' ' + unrelated + '\\n');
`;

const OTHER = `import { mkdirSync, writeFileSync } from 'node:fs';
const [out, ms] = process.argv.slice(2);
await new Promise((r) => setTimeout(r, Number(ms ?? 0)));
mkdirSync(out + '/o', { recursive: true });
writeFileSync(out + '/o/x.txt', 'x\\n');
`;

const LIST = `import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
const [out] = process.argv.slice(2);
const seen = ['o', 'q'].flatMap((d) => { try { return readdirSync(out + '/' + d).map((f) => d + '/' + f); } catch { return []; } });
mkdirSync(out + '/l', { recursive: true });
writeFileSync(out + '/l/list.txt', seen.sort().join(',') + '\\n');
`;

const SLOW = `import { mkdirSync, writeFileSync } from 'node:fs';
const [out, ms] = process.argv.slice(2);
await new Promise((r) => setTimeout(r, Number(ms)));
mkdirSync(out + '/q', { recursive: true });
writeFileSync(out + '/q/y.txt', 'y\\n');
`;

/** @param {string[]} notices */
const timeless = (notices) => notices.map((n) => n.replace(/\(\d+\.\d s\)$/, '(s)'));

test('two registries that do not wait for each other run at the same time', { skip: availableParallelism() < 2 ? 'one processor' : false }, async () => {
  const sync = tempDir('square2-sync-');
  const repo = registryRepo((m) => {
    m.files['gen/meet.mjs'] = MEET;
    m.files['a/met.txt'] = 'met\n';
    m.files['b/met.txt'] = 'met\n';
    m.registries.splice(0, m.registries.length,
      registry('reg-a', { sources: ['gen/meet.mjs'], generator: { argv: ['node', 'gen/meet.mjs', 'a', 'b', sync, '{out}'] }, outputs: ['a/*.txt'] }),
      registry('reg-b', { sources: ['gen/meet.mjs'], generator: { argv: ['node', 'gen/meet.mjs', 'b', 'a', sync, '{out}'] }, outputs: ['b/*.txt'] }));
  });
  const res = await runCheck(repo);
  assert.deepEqual(res.lines, [], 'each generator saw the other one start before it ended');
});

test('a dependent starts only after its producer ended, and sees only the fresh files of the registries it comes after', async () => {
  const sync = tempDir('square2-sync-');
  const repo = registryRepo((m) => {
    Object.assign(m.files, { 'gen/produce.mjs': PRODUCE, 'gen/consume.mjs': CONSUME, 'gen/other.mjs': OTHER, 'p/one.txt': 'one\n', 'p/two.txt': 'two\n', 'o/x.txt': 'x\n', 'd/seen.txt': 'true true false\n', 'c/seen.txt': 'true false false\n' });
    m.registries.splice(0, m.registries.length,
      registry('reg-producer', { sources: ['gen/produce.mjs'], generator: { argv: ['node', 'gen/produce.mjs', sync, '{out}'] }, outputs: ['p/*.txt'] }),
      registry('reg-consumer', { sources: ['gen/consume.mjs'], generator: { argv: ['node', 'gen/consume.mjs', 'd', sync, '{out}'] }, outputs: ['d/seen.txt'], after: ['reg-producer'], inputs: 'out' }),
      registry('reg-checkout', { sources: ['gen/consume.mjs'], generator: { argv: ['node', 'gen/consume.mjs', 'c', sync, '{out}'] }, outputs: ['c/seen.txt'], after: ['reg-producer'], inputs: 'checkout' }),
      registry('reg-other', { sources: ['gen/other.mjs'], generator: { argv: ['node', 'gen/other.mjs', '{out}'] }, outputs: ['o/*.txt'] }));
  });
  const res = await runCheck(repo);
  assert.deepEqual(res.lines, []);
  assert.equal(res.notices.length, 4);
});

test('a dependent of a dependent reads the fresh files of every registry it comes after', async () => {
  const repo = registryRepo((m) => {
    Object.assign(m.files, { 'gen/other.mjs': OTHER, 'gen/slow.mjs': SLOW, 'gen/list.mjs': LIST, 'o/x.txt': 'x\n', 'q/y.txt': 'y\n', 'l/list.txt': 'o/x.txt,q/y.txt\n' });
    m.registries.splice(0, m.registries.length,
      registry('reg-o', { sources: ['gen/other.mjs'], generator: { argv: ['node', 'gen/other.mjs', '{out}', '0'] }, outputs: ['o/*.txt'] }),
      registry('reg-q', { sources: ['gen/slow.mjs'], generator: { argv: ['node', 'gen/slow.mjs', '{out}', '0'] }, outputs: ['q/*.txt'], after: ['reg-o'], inputs: 'out' }),
      registry('reg-l', { sources: ['gen/list.mjs'], generator: { argv: ['node', 'gen/list.mjs', '{out}'] }, outputs: ['l/*.txt'], after: ['reg-q'], inputs: 'out' }));
  });
  assert.deepEqual((await runCheck(repo)).lines, []);
});

test('the result does not depend on which registry ends first', async () => {
  const repo = registryRepo((m) => {
    Object.assign(m.files, { 'gen/other.mjs': OTHER, 'gen/slow.mjs': SLOW, 'gen/list.mjs': LIST, 'o/x.txt': 'x\n', 'q/y.txt': 'stale\n', 'l/list.txt': 'o/x.txt\n' });
    m.registries.splice(0, m.registries.length,
      registry('reg-o', { sources: ['gen/other.mjs'], generator: { argv: ['node', 'gen/other.mjs', '{out}', '0'] }, outputs: ['o/*.txt'] }),
      registry('reg-q', { sources: ['gen/slow.mjs'], generator: { argv: ['node', 'gen/slow.mjs', '{out}', '0'] }, outputs: ['q/*.txt'] }),
      registry('reg-l', { sources: ['gen/list.mjs'], generator: { argv: ['node', 'gen/list.mjs', '{out}'] }, outputs: ['l/*.txt'], after: ['reg-o', 'reg-q'], inputs: 'out' }));
  });
  /** @type {{ lines: string[], notices: string[] } | null} */
  let first = null;
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 250 }), fc.integer({ min: 0, max: 250 }), async (msO, msQ) => {
    const res = await runCheck(repo, {
      model: (m) => {
        const arch = structuredClone(/** @type {any} */ (m.architecture));
        arch.registries.find((/** @type {any} */ r) => r.id === 'reg-o').generator.argv[3] = String(msO);
        arch.registries.find((/** @type {any} */ r) => r.id === 'reg-q').generator.argv[3] = String(msQ);
        return { ...m, architecture: arch };
      },
    });
    const now = { lines: res.lines, notices: timeless(res.notices) };
    if (first === null) first = now;
    else assert.deepEqual(now, first);
  }), { numRuns: 4 });
  assert.deepEqual(/** @type {any} */ (first).lines.map((/** @type {string} */ l) => l.split(' ')[1]), ['q/y.txt', 'l/list.txt']);
});

test('a failed producer stops its dependents, with one notice each and no finding, and nothing else', async () => {
  const repo = registryRepo((m) => {
    Object.assign(m.files, { 'gen/other.mjs': OTHER, 'o/x.txt': 'x\n' });
    m.registries.splice(0, m.registries.length,
      registry('reg-bad', { generator: { argv: ['node', '-e', 'process.exit(4)', '{out}'] }, outputs: ['bad/*.txt'] }),
      registry('reg-next', { generator: { argv: ['node', '-e', 'process.exit(0)', '{out}', 'next'] }, outputs: ['next/*.txt'], after: ['reg-bad'], inputs: 'out' }),
      registry('reg-last', { generator: { argv: ['node', '-e', 'process.exit(0)', '{out}', 'last'] }, outputs: ['last/*.txt'], after: ['reg-next'], inputs: 'checkout' }),
      registry('reg-other', { sources: ['gen/other.mjs'], generator: { argv: ['node', 'gen/other.mjs', '{out}'] }, outputs: ['o/*.txt'] }));
  });
  const res = await runCheck(repo);
  assert.equal(res.findings.length, 1, res.lines.join('\n'));
  assert.equal(res.findings[0]?.subject, 'generator of registry reg-bad failed');
  assert.deepEqual(timeless(res.notices), [
    'registry reg-next: not run, because registry reg-bad, which it comes after, failed',
    'registry reg-last: not run, because registry reg-bad, which it comes after, failed',
    'registry reg-other: 1 file(s) regenerated and compared with the work tree (s)',
  ]);
  assert.deepEqual(res.calls.map((c) => c.argv.at(-1)).filter((a) => a === 'next' || a === 'last'), [], 'the dependents never started');
});

test('every generator gets the allow-listed environment', async () => {
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'token-value-for-the-test';
  try {
    const repo = registryRepo((m) => {
      m.files['env/seen.txt'] = 'false\n';
      m.registries.push(registry('reg-env', { generator: { argv: ['node', '-e', "const fs=require('fs');fs.mkdirSync(process.argv[1]+'/env',{recursive:true});fs.writeFileSync(process.argv[1]+'/env/seen.txt',String('GITHUB_TOKEN' in process.env)+'\\n')", '{out}'] }, outputs: ['env/*.txt'] }));
    });
    assert.deepEqual((await runCheck(repo)).lines, [], 'the generator saw no GITHUB_TOKEN');
    const printed = await runCheck(repo, {
      model: (m) => {
        const arch = structuredClone(/** @type {any} */ (m.architecture));
        arch.registries.find((/** @type {any} */ r) => r.id === 'reg-env').generator.argv = ['node', '-e', 'console.error(JSON.stringify(process.env)); process.exit(5)', '{out}'];
        return { ...m, architecture: arch };
      },
    });
    assert.equal(printed.findings.length, 1);
    assert.equal(printed.lines[0], "[ARCH-REGISTRY] .square2/architecture.json registry reg-env: the generator failed (exited 5) with a temporary output directory that check removes: node -e 'console.error(JSON.stringify(process.env)); process.exit(5)' {out} — Instead: fix the cause and run square2 check again (it regenerates the producers first); square2 generate runs the same chain in the checkout");
    const own = printed.notices.filter((n) => n.startsWith('registry reg-env: ') && !n.includes('file(s) regenerated'));
    assert.ok(own.length > 0 && own.some((n) => n.includes('"PATH":')), own.join('\n'));
    assert.ok(!own.some((n) => /GITHUB_TOKEN|token-value-for-the-test/.test(n)), own.join('\n'));
    assert.doesNotMatch(printed.lines[0] ?? '', /GITHUB_TOKEN|token-value-for-the-test/);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved;
  }
});
