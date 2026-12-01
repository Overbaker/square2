import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { DEFAULT_TIMEOUT_S, generateRegistries } from '../../src/checks/builtin/registries.mjs';
import { git as fixtureGit, tempDir } from '../support/model-fixture.mjs';
import { checkContext, cleanup } from '../support/repo-fixture.mjs';
import { REGISTRY, registry, registryRepo, runCheck, runGenerate } from '../support/registry-fixture.mjs';

after(cleanup);

/** @typedef {import('../../src/model/load.mjs').Model} Model */
/** @typedef {import('../../src/base/process.mjs').Run} Run */

/**
 * @param {Model} m
 * @param {(registries: any[], arch: any) => void} change
 * @returns {Model}
 */
function withRegistries(m, change) {
  const arch = structuredClone(/** @type {any} */ (m.architecture));
  change(arch.registries, arch);
  return { ...m, architecture: arch };
}

/** @param {() => Promise<unknown>} fn @param {string} code @returns {Promise<ToolError>} */
async function rejectsWith(fn, code) {
  /** @type {unknown} */
  let caught;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof ToolError, `expected ToolError ${code}, got ${caught instanceof Error ? caught.stack : String(caught)}`);
  assert.equal(caught.code, code, caught.message);
  return caught;
}

/**
 * @param {string} dir
 * @param {() => Promise<void>} fn
 */
async function withTmpdir(dir, fn) {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  }
}

/** @type {Run} */
const neverRun = async () => { throw new Error('no program may start'); };

/** @param {string} code */
const writer = (code) => ['node', '-e', `const fs=require('fs');const path=require('path');const o=process.argv[1];const w=(p,t)=>{fs.mkdirSync(path.dirname(path.join(o,p)),{recursive:true});fs.writeFileSync(path.join(o,p),t)};${code}`, '{out}'];

test('generate refuses an untracked link at a path that an output glob matches, and the file behind it stays', async () => {
  const repo = registryRepo((m) => { m.files['gen/source.txt'] = 'alpha\nbeta\ngamma\ndelta\n'; });
  const victim = join(tempDir('square2-victim-'), 'victim.txt');
  writeFileSync(victim, 'keep\n');
  symlinkSync(victim, join(repo.root, 'out/item-3.txt'));
  const r = await runGenerate(repo, { run: neverRun });
  assert.equal(r.problems.length, 1);
  assert.ok(r.problems[0]?.startsWith('[ARCH-REGISTRY] out/item-3.txt is a symbolic link'), r.problems[0]);
  assert.equal(readFileSync(victim, 'utf8'), 'keep\n');
});

test('a linked directory below a wildcard stops generate only when tracked outputs lie below it, and the files behind it stay', async () => {
  for (const tracked of [false, true]) {
    const repo = registryRepo((m) => { if (tracked) m.files['deep/sub/v.txt'] = 'tracked\n'; });
    const outside = tempDir('square2-victim-');
    writeFileSync(join(outside, 'v.txt'), 'keep\n');
    mkdirSync(join(repo.root, 'deep'), { recursive: true });
    rmSync(join(repo.root, 'deep/sub'), { recursive: true, force: true });
    symlinkSync(outside, join(repo.root, 'deep/sub'));
    /** @type {string[][]} */
    const started = [];
    const r = await runGenerate(repo, {
      run: async (argv) => { started.push(argv); return { code: 0, signal: null, stdout: '', stderr: '' }; },
      model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-deep', { generator: { argv: writer("w('deep/sub/v.txt','changed')") }, outputs: ['deep/**/*.txt'] })); }),
    });
    if (tracked) {
      assert.ok(r.problems[0]?.startsWith('[ARCH-REGISTRY] deep/sub is a symbolic link'), r.problems[0]);
      assert.deepEqual(started, []);
    } else {
      assert.deepEqual(r.problems, []);
    }
    assert.equal(readFileSync(join(outside, 'v.txt'), 'utf8'), 'keep\n');
  }
});

test('a link at a brace or class part of an output glob stops generate when tracked outputs lie below it', async () => {
  for (const [glob, link] of [['dir/{a,b}/*.txt', 'dir/a'], ['dir/v[0-9]/*.txt', 'dir/v1']]) {
    for (const tracked of [false, true]) {
      const repo = registryRepo((m) => { if (tracked) m.files[`${link}/v.txt`] = 'tracked\n'; });
      const outside = tempDir('square2-victim-');
      writeFileSync(join(outside, 'v.txt'), 'keep\n');
      mkdirSync(join(repo.root, 'dir'), { recursive: true });
      rmSync(join(repo.root, link), { recursive: true, force: true });
      symlinkSync(outside, join(repo.root, link));
      const r = await runGenerate(repo, {
        run: async () => ({ code: 0, signal: null, stdout: '', stderr: '' }),
        model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-dir', { generator: { argv: writer(`w('${link}/v.txt','changed')`) }, outputs: [glob] })); }),
      });
      if (tracked) assert.ok(r.problems[0]?.startsWith(`[ARCH-REGISTRY] ${link} is a symbolic link`), `${glob}: ${r.problems[0]}`);
      else assert.deepEqual(r.problems, [], glob);
      assert.equal(readFileSync(join(outside, 'v.txt'), 'utf8'), 'keep\n');
    }
  }
});

test('a link that no output can reach does not stop generate', async () => {
  const repo = registryRepo();
  symlinkSync(tempDir('square2-elsewhere-'), join(repo.root, 'notes'));
  const r = await runGenerate(repo);
  assert.deepEqual(r.problems, []);
});

test('copied fresh files that a dependent does not change are not its produced files', async () => {
  const repo = registryRepo();
  const res = await runCheck(repo, {
    model: (m) => withRegistries(m, (rs) => {
      rs.splice(0, rs.length,
        registry('reg-p', { generator: { argv: writer("w('p/b1.txt','b\\n')") }, outputs: ['p/*.txt'] }),
        registry('reg-d', { generator: { argv: ['node', '-e', '', '{out}'] }, outputs: ['p/b*.txt', 'q/never.txt'], after: ['reg-p'], inputs: 'out' }));
    }),
  });
  assert.deepEqual(res.findings.filter((f) => f.path === 'p/b1.txt' && !f.subject.startsWith('registry ')).map((f) => f.subject), ['new output of registry reg-p is missing']);
  assert.deepEqual(res.findings.filter((f) => f.subject.includes('of registry reg-d')).map((f) => f.subject), [
    'output glob p/b*.txt of registry reg-d matches no produced file',
    'output glob q/never.txt of registry reg-d matches no produced file',
  ]);
  assert.ok(res.notices.some((n) => n.startsWith('registry reg-d: 0 file(s) regenerated')), res.notices.join('\n'));
});

test('a copied fresh file that a dependent changes or removes is a write finding', async () => {
  for (const code of ["w('p/b1.txt','changed')", "fs.rmSync(path.join(o,'p/b1.txt'))"]) {
    const res = await runCheck(registryRepo(), {
      model: (m) => withRegistries(m, (rs) => {
        rs.splice(0, rs.length,
          registry('reg-p', { generator: { argv: writer("w('p/b1.txt','b\\n')") }, outputs: ['p/*.txt'] }),
          registry('reg-d', { generator: { argv: writer(code) }, outputs: ['d/*.txt'], after: ['reg-p'], inputs: 'out' }));
      }),
    });
    assert.ok(res.findings.some((f) => f.path === 'p/b1.txt' && /by the generator of registry reg-d outside its declared outputs, as an output of registry reg-p/.test(f.message ?? '')), res.lines.join('\n'));
  }
});

test('a failed generator gives the same finding on every run, without the temporary directory, the root or its output; its standard error goes to notices', async () => {
  const repo = registryRepo();
  const failing = (/** @type {Model} */ m) => withRegistries(m, (rs) => { rs[1].generator.argv = ['node', '-e', "for (let i = 0; i < 25; i++) console.error('line-' + (i * 3)); process.exit(7)", '{out}', '{root}']; });
  const tmp = tempDir('square2-tmp-');
  /** @type {Awaited<ReturnType<typeof runCheck>>[]} */
  const runs = [];
  await withTmpdir(tmp, async () => {
    runs.push(await runCheck(repo, { model: failing }));
    runs.push(await runCheck(repo, { model: failing }));
  });
  const [first, second] = /** @type {[any, any]} */ (runs);
  assert.deepEqual(first.findings, second.findings);
  assert.deepEqual(first.final, second.final);
  assert.equal(first.findings.length, 1);
  const f = first.findings[0];
  assert.equal(f.message, "registry reg-zeta-items: the generator failed (exited 7) with a temporary output directory that check removes: node -e 'for (let i = 0; i < 25; i++) console.error('\\''line-'\\'' + (i * 3)); process.exit(7)' {out} {root}");
  for (const text of [f.message, f.instead, f.subject]) {
    assert.doesNotMatch(text, /[\r\n]/);
    assert.ok(!text.includes(tmp) && !text.includes(repo.root) && !text.includes('line-72'), text);
  }
  const causes = first.notices.filter((/** @type {string} */ n) => n.includes('line-'));
  assert.deepEqual(causes, Array.from({ length: 20 }, (_, i) => `registry reg-zeta-items: line-${(i + 5) * 3}`));
  const g = await runGenerate(repo, { model: failing });
  assert.equal(g.problems.length, 1);
  assert.ok(!g.problems[0]?.includes(repo.root) && !g.problems[0]?.includes('line-72'), g.problems[0]);
  assert.ok(g.problems[0]?.includes("process.exit(7)' {out} {root}, then"), g.problems[0]);
  assert.equal(g.notices.filter((n) => n.startsWith('registry reg-zeta-items: line-')).length, 20);
});

test('a produced name that is no repository path, or a path below .git, is one finding at the model file and is not compared', async () => {
  const names = [['a\nb.txt', 'name'], ['a\tb.txt', 'name'], ['C:evil.txt', 'name'], ['back\\slash.txt', 'name'], ['.git/x', 'git']];
  const res = await runCheck(registryRepo(), {
    model: (m) => withRegistries(m, (rs) => {
      rs.push(registry('reg-odd', { generator: { argv: writer(`for (const n of ${JSON.stringify(names.map(([n]) => n))}) w(n,'x')`) }, outputs: ['*.txt', '.git/*'] }));
    }),
  });
  const odd = res.findings.filter((f) => f.subject.startsWith('registry reg-odd produced'));
  assert.deepEqual(odd.map((f) => f.path), names.map(() => '.square2/architecture.json'), res.lines.join('\n'));
  for (const [name, kind] of names) {
    const f = odd.find((x) => (x.message ?? '').includes(JSON.stringify(name)));
    assert.ok(f, name);
    assert.equal(f.subject, kind === 'git' ? 'registry reg-odd produced a path below .git' : 'registry reg-odd produced a name that is no repository path');
  }
  assert.equal(odd.length, names.length);
  assert.ok(res.final.length > 0);
});

test('generate refuses a registry whose output lies below .git and runs nothing', async () => {
  const repo = registryRepo();
  const r = await runGenerate(repo, { run: neverRun, model: (m) => withRegistries(m, (rs) => { rs.push(registry('reg-git', { generator: { argv: writer("w('.git/x','x')") }, outputs: ['.git/x'] })); }) });
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0] ?? '', /registries\/reg-git output "\.git\/x" lies below \.git; nothing was run/);
  assert.equal(existsSync(join(repo.root, '.git/x')), false);
});

test('{out} and {root} are replaced in one pass: a temporary directory whose path holds {root} stays whole', async () => {
  const repo = registryRepo();
  const tmp = join(tempDir('square2-tmp-'), 'sq2-{root}-x');
  mkdirSync(tmp);
  await withTmpdir(tmp, async () => {
    const res = await runCheck(repo);
    assert.deepEqual(res.lines, []);
  });
  assert.deepEqual(readdirSync(tmp), []);
});

test('a TMPDIR that does not exist or is no directory is S2-TOOL', async () => {
  const repo = registryRepo();
  const missing = join(tempDir('square2-tmp-'), 'absent');
  const file = join(tempDir('square2-tmp-'), 'file');
  writeFileSync(file, 'x');
  for (const dir of [missing, file]) {
    await withTmpdir(dir, async () => {
      const err = await rejectsWith(() => runCheck(repo), 'S2-TOOL');
      assert.match(err.message, /does not exist or is no directory/);
    });
  }
  assert.equal(existsSync(missing), false);
});

test('an output directory that cannot be read is S2-TOOL', async () => {
  const repo = registryRepo();
  const err = await rejectsWith(() => runCheck(repo, { model: (m) => withRegistries(m, (rs) => { rs[1].generator.argv = ['node', '-e', "const fs=require('fs');fs.rmSync(process.argv[1],{recursive:true});fs.writeFileSync(process.argv[1],'x')", '{out}']; }) }), 'S2-TOOL');
  assert.match(err.message, /cannot read the output directory of registry reg-zeta-items/);
});

test('a produced file above 2 GiB is hashed in chunks', { timeout: 120_000 }, async () => {
  const repo = registryRepo();
  const res = await runCheck(repo, {
    model: (m) => withRegistries(m, (rs) => {
      rs.push(registry('reg-big', { generator: { argv: ['node', '-e', "const fs=require('fs');fs.mkdirSync(process.argv[1]+'/big',{recursive:true});const fd=fs.openSync(process.argv[1]+'/big/huge.bin','w');fs.ftruncateSync(fd,2**31+1);fs.closeSync(fd)", '{out}'] }, outputs: ['big/*.bin'] }));
    }),
  });
  assert.deepEqual(res.findings.filter((f) => f.subject.includes('reg-big')).map((f) => f.subject), ['new output of registry reg-big is missing']);
});

test('a failing git command is S2-TOOL for check and for generate', async () => {
  const repo = registryRepo();
  const ctx = await checkContext(repo, { ids: [REGISTRY] });
  writeFileSync(join(repo.root, '.git/index'), 'broken');
  const { check } = await import('../../src/checks/builtin/registries.mjs');
  await rejectsWith(() => check.check(ctx), 'S2-TOOL');
  await rejectsWith(() => generateRegistries({ root: repo.root, model: ctx.model, run: neverRun, notice: () => {} }), 'S2-TOOL');
});

test('a cycle in "after" that reaches the check or generate is S2-MODEL', async () => {
  const repo = registryRepo();
  const cycle = (/** @type {Model} */ m) => withRegistries(m, (rs) => { rs[1].after = ['reg-alpha-summary']; rs[1].inputs = 'out'; });
  await rejectsWith(() => runCheck(repo, { model: cycle }), 'S2-MODEL');
  const ctx = await checkContext(repo, { ids: [REGISTRY], model: cycle });
  await rejectsWith(() => generateRegistries({ root: repo.root, model: ctx.model, run: neverRun, notice: () => {} }), 'S2-MODEL');
});

test('a produced file that git does not list: missing, no regular file, ignored by git, not tracked', async () => {
  const repo = registryRepo((m) => { m.files['gen/source.txt'] = 'alpha\nbeta\ngamma\ndelta\n'; });
  const subject = async () => (await runCheck(repo)).findings.find((f) => f.path === 'out/item-3.txt');
  assert.equal((await subject())?.subject, 'new output of registry reg-zeta-items is missing');
  symlinkSync('item-0.txt', join(repo.root, 'out/item-3.txt'));
  const link = await subject();
  assert.equal(link?.subject, 'output of registry reg-zeta-items is no regular file');
  assert.match(link?.message ?? '', /holds a link, a special file or a path below a link/);
  rmSync(join(repo.root, 'out/item-3.txt'));
  writeFileSync(join(repo.root, 'out/item-3.txt'), '# generated by gen/items.mjs\nDELTA\n');
  writeFileSync(join(repo.root, '.gitignore'), `${readFileSync(join(repo.root, '.gitignore'), 'utf8')}out/item-3.txt\n`);
  const ignored = await subject();
  assert.equal(ignored?.subject, 'output of registry reg-zeta-items is ignored by git');
  assert.match(ignored?.message ?? '', /git ignores it/);
  repo.git(['checkout', '--', '.gitignore']);
  assert.equal((await subject())?.subject, 'output of registry reg-zeta-items is not tracked');
});

test('a new output that was never added and a tracked output that was deleted have different subjects', async () => {
  const fresh = (await runCheck(registryRepo((m) => { m.files['gen/source.txt'] = 'alpha\nbeta\ngamma\ndelta\n'; }))).findings.find((f) => f.path === 'out/item-3.txt');
  const repo = registryRepo();
  rmSync(join(repo.root, 'out/item-0.txt'));
  const deleted = (await runCheck(repo)).findings.find((f) => f.path === 'out/item-0.txt');
  assert.equal(fresh?.subject, 'new output of registry reg-zeta-items is missing');
  assert.equal(deleted?.subject, 'tracked output of registry reg-zeta-items is missing');
});

test('a generator stopped at its time limit is S2-TOOL with the registry, the limit and the command', { timeout: 60_000 }, async () => {
  const repo = registryRepo();
  const slow = (/** @type {Model} */ m) => withRegistries(m, (rs) => { rs[1].generator = { argv: ['node', '-e', 'setTimeout(() => {}, 20000)', '{out}'], timeout_s: 1 }; });
  const started = Date.now();
  const err = await rejectsWith(() => runCheck(repo, { model: slow }), 'S2-TOOL');
  assert.ok(Date.now() - started < 15_000, 'the limit of 1 s was used');
  assert.equal(err.message, "registry reg-zeta-items: the generator was stopped at its time limit of 1 s: node -e 'setTimeout(() => {}, 20000)' {out}");
  const prep = await rejectsWith(() => runCheck(repo, { model: (m) => withRegistries(slow(m), (rs) => { rs[1].prepare = ['node', '-e', 'setTimeout(() => {}, 20000)']; rs[1].generator.argv = ['node', '-e', '', '{out}']; }) }), 'S2-TOOL');
  assert.match(prep.message, /^registry reg-zeta-items: the prepare command was stopped at its time limit of 1 s: node -e/);
  const g = await runGenerate(repo, { model: slow });
  assert.match(g.problems[0] ?? '', /registry reg-zeta-items: the generator was stopped at its time limit of 1 s/);
});

test('the time limit reaches run: 900 s by default, timeout_s when it is set', async () => {
  assert.equal(DEFAULT_TIMEOUT_S, 900);
  const repo = registryRepo();
  /** @type {Array<number | undefined>} */
  const limits = [];
  /** @type {Run} */
  const record = async (_argv, opts) => { limits.push(opts.timeoutMs); return { code: 0, signal: null, stdout: '', stderr: '' }; };
  await runCheck(repo, { run: record, model: (m) => withRegistries(m, (rs) => { rs[0].prepare = ['node', '-e', '']; }) });
  assert.deepEqual(limits, [900_000, 900_000, 900_000]);
  limits.length = 0;
  await runCheck(repo, { run: record, model: (m) => withRegistries(m, (rs) => { rs[1].generator.timeout_s = 7; }) });
  assert.deepEqual([...limits].sort(), [7000, 900_000]);
  limits.length = 0;
  await runGenerate(repo, { run: record, model: (m) => withRegistries(m, (rs) => { rs[1].generator.timeout_s = 3; }) });
  assert.deepEqual(limits, [3000, 900_000]);
});

test('a generator stopped by a signal before its time limit stays a finding', async () => {
  const res = await runCheck(registryRepo(), { run: async () => ({ code: null, signal: 'SIGKILL', stdout: '', stderr: '' }) });
  assert.ok(res.findings.some((f) => f.message === 'registry reg-zeta-items: the generator failed (stopped by SIGKILL) with a temporary output directory that check removes: node gen/items.mjs --out-root {out}'), res.lines.join('\n'));
});

test('generate with no registry returns at once, also outside a repository', async () => {
  const dir = tempDir('square2-norepo-');
  const model = /** @type {Model} */ (/** @type {unknown} */ ({ policy: {}, architecture: { registries: [] } }));
  assert.deepEqual(await generateRegistries({ root: dir, model, run: neverRun, notice: () => {} }), { problems: [], status: [] });
  const none = /** @type {Model} */ (/** @type {unknown} */ ({ policy: {}, architecture: null }));
  assert.deepEqual(await generateRegistries({ root: dir, model: none, run: neverRun, notice: () => {} }), { problems: [], status: [] });
});

test('fresh files copied for inputs "out" keep their executable bit', async () => {
  const repo = registryRepo((m) => {
    m.files['p/run.sh'] = '#!/bin/sh\n';
    m.files['d/seen.txt'] = 'true\n';
    m.registries.splice(0, m.registries.length,
      registry('reg-p', { generator: { argv: writer("w('p/run.sh','#!/bin/sh\\n');fs.chmodSync(path.join(o,'p/run.sh'),0o755)") }, outputs: ['p/*.sh'] }),
      registry('reg-d', { generator: { argv: writer("w('d/seen.txt',String((fs.statSync(path.join(o,'p/run.sh')).mode & 0o100) !== 0)+'\\n')") }, outputs: ['d/*.txt'], after: ['reg-p'], inputs: 'out' }));
  });
  chmodSync(join(repo.root, 'p/run.sh'), 0o755);
  repo.git(['add', 'p/run.sh']);
  assert.deepEqual((await runCheck(repo)).lines, []);
});

test('at most as many generators run at once as the machine has processors', async () => {
  const limit = availableParallelism();
  const repo = registryRepo();
  let active = 0;
  let most = 0;
  /** @type {Run} */
  const counting = async () => {
    active++;
    most = Math.max(most, active);
    await new Promise((r) => setTimeout(r, 40));
    active--;
    return { code: 0, signal: null, stdout: '', stderr: '' };
  };
  await runCheck(repo, {
    run: counting,
    model: (m) => withRegistries(m, (rs) => {
      for (let i = 0; i < limit + 4; i++) rs.push(registry(`reg-many-${String(i).padStart(3, '0')}`, { generator: { argv: ['node', '-e', '', '{out}'] }, outputs: [`many/${i}.txt`] }));
    }),
  });
  assert.ok(most <= limit, `${most} > ${limit}`);
  if (limit > 1) assert.ok(most > 1, 'they overlap');
});

test('without the architecture file the check is S2-MODEL', async () => {
  await rejectsWith(() => runCheck(registryRepo(), { model: (m) => ({ ...m, architecture: null }) }), 'S2-MODEL');
});

test('line ends: a registry output with mixed line ends is S2-EOL', async () => {
  const repo = registryRepo();
  writeFileSync(join(repo.root, 'out/item-0.txt'), '# generated by gen/items.mjs\r\nALPHA\n');
  const err = await rejectsWith(() => runCheck(repo, { run: neverRun }), 'S2-EOL');
  assert.match(err.message, /^out\/item-0\.txt has CRLF line ends/);
});

test('line ends: in a clone with core.autocrlf=true the registry outputs are S2-EOL', async () => {
  const repo = registryRepo((m) => { m.files['.gitattributes'] = '.square2/** -text\ndocs/** -text\n'; });
  const clone = join(tempDir('square2-crlf-'), 'clone');
  const r = spawnSync('git', ['-c', 'core.autocrlf=true', '-c', 'core.hooksPath=/dev/null', 'clone', '-q', repo.root, clone], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  fixtureGit(clone, ['config', 'core.autocrlf', 'true']);
  assert.match(readFileSync(join(clone, 'out/item-0.txt'), 'utf8'), /\r\n/);
  const err = await rejectsWith(() => runCheck({ root: clone }, { run: neverRun }), 'S2-EOL');
  assert.match(err.message, /^out\/item-0\.txt has CRLF line ends in the work tree but LF in the index.*more registry output/);
});

test('the environment that a failed generator prints reaches the notices without GITHUB_TOKEN', async () => {
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'token-value-for-the-test';
  try {
    const res = await runCheck(registryRepo(), { model: (m) => withRegistries(m, (rs) => { rs[1].generator.argv = ['node', '-e', 'for (const k of Object.keys(process.env).sort()) console.error(k); process.exit(5)', '{out}']; }) });
    assert.equal(res.findings.length, 1);
    const printed = res.notices.filter((n) => n.startsWith('registry reg-zeta-items: ') && !n.includes('file(s)'));
    assert.ok(printed.includes('registry reg-zeta-items: PATH'), printed.join('\n'));
    assert.ok(!printed.some((n) => /GITHUB_TOKEN|token-value-for-the-test/.test(n)), printed.join('\n'));
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved;
  }
});
