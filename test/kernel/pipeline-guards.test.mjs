import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { ToolError } from '../../src/base/diagnostics.mjs';
import { PATTERN_TIMEOUTS } from '../../src/checks/engines/pattern.mjs';
import { archiveReports, cacheReport, reportProblem } from '../../src/kernel/reports.mjs';
import { boundedRun, judgeFixture, runSelftest } from '../../src/kernel/run.mjs';
import { TODAY, engineGuardrail, tempDir } from '../support/model-fixture.mjs';
import { RECORDED_REPORT, shown } from '../support/pipeline-fixture.mjs';
import { FLAG_SCRIPT } from '../support/pipeline-programs.mjs';
import { ENGINE_ID, cleanup, pipeline, pipelineRepo } from '../support/pipeline-repo.mjs';

after(cleanup);

/** A clean committed repository with the pattern guardrail in a state, and the report of its check. */
async function reportIn(/** @type {'observe' | 'enforce'} */ state) {
  const repo = pipelineRepo({ guardrails: [{ ...engineGuardrail(), state }], edit: (m) => { m.architecture = null; } });
  repo.put('src/v.ts', "import x from 'vendor';\n");
  const sha = repo.commit('violation');
  const r = await pipeline(repo.root);
  return { repo, sha, doc: /** @type {Record<string, any>} */ (JSON.parse(r.text)) };
}

const ENFORCE = await reportIn('enforce');
const OBSERVE = await reportIn('observe');

test('cacheReport: two calls at once for one commit both succeed', async () => {
  const { repo, doc } = ENFORCE;
  const both = await Promise.all([cacheReport(repo.root, doc), cacheReport(repo.root, doc)]);
  assert.ok(both.every((f) => typeof f === 'string' && existsSync(f)));
  assert.notEqual(both[0], both[1]);
});

test('cacheReport: a directory that appears between the look and the create is accepted', async () => {
  const { repo, doc } = OBSERVE;
  const real = fs.mkdirSync;
  /** @type {string[]} */
  const raced = [];
  fs.mkdirSync = /** @type {any} */ ((/** @type {string} */ path, /** @type {any} */ opts) => {
    if (String(path).includes('square2-reports')) {
      raced.push(String(path));
      real(path, opts);
    }
    return real(path, opts);
  });
  syncBuiltinESMExports();
  try {
    const file = await cacheReport(repo.root, doc);
    assert.ok(file !== null && existsSync(file));
  } finally {
    fs.mkdirSync = real;
    syncBuiltinESMExports();
  }
  assert.equal(raced.length, 2, 'both directories were raced');
});

test('reportProblem: the recorded report of the fixture and a report with a guardrail in observe are complete', () => {
  const recorded = readFileSync(RECORDED_REPORT, 'utf8');
  assert.equal(reportProblem(recorded, JSON.parse(recorded).head_sha), null);
  assert.equal(OBSERVE.doc.guardrails[ENGINE_ID].advisory, 1);
  assert.equal(reportProblem(JSON.stringify(OBSERVE.doc), OBSERVE.sha), null);
  assert.equal(reportProblem(JSON.stringify(ENFORCE.doc), ENFORCE.sha), null);
});

test('reportProblem: counts, states and plans that no check gives are refused', () => {
  /** @type {Array<[{ doc: Record<string, any>, sha: string }, (doc: Record<string, any>) => void, RegExp]>} */
  const cases = [
    [ENFORCE, (d) => { const g = d.guardrails[ENGINE_ID]; g.new -= 1; g.advisory += 1; d.findings[0].class = 'advisory'; }, /advisory for guardrail S2-NO-VENDOR, which is in enforce/],
    [OBSERVE, (d) => { const g = d.guardrails[ENGINE_ID]; g.advisory -= 1; g.baselined += 1; d.findings[0].class = 'baselined'; }, /baselined for guardrail S2-NO-VENDOR, which is in observe/],
    [OBSERVE, (d) => { const g = d.guardrails[ENGINE_ID]; g.advisory -= 1; g.excepted += 1; d.findings[0].class = 'excepted'; d.findings[0].exception = 'E-1'; }, /excepted for guardrail S2-NO-VENDOR, which is in observe/],
    [OBSERVE, (d) => { const g = d.guardrails[ENGINE_ID]; g.advisory -= 1; g.new += 1; d.findings[0].class = 'new'; d.exit_code = 1; }, /new for guardrail S2-NO-VENDOR, which is in observe/],
    [OBSERVE, (d) => { d.guardrails[ENGINE_ID].state = 'demoted'; }, /in demoted, which check does not run/],
    [ENFORCE, (d) => { d.plan.only = ['S2-*']; }, /plan\.only/],
    [ENFORCE, (d) => { d.plan.guardrails = []; }, /planned guardrails that differ/],
    [ENFORCE, (d) => { d.plan.guardrails = [ENGINE_ID, 'S2-OTHER-X']; }, /planned guardrails that differ/],
    [OBSERVE, (d) => { d.findings[0].class = 'new'; }, /finding of class new for guardrail S2-NO-VENDOR, which is in observe/],
  ];
  for (const [base, change, why] of cases) {
    const doc = structuredClone(base.doc);
    change(doc);
    assert.match(String(reportProblem(JSON.stringify(doc), base.sha)), why, why.source);
  }
});

test('archiveReports: two different files with equal content are different; a link to the target is the target', () => {
  const text = JSON.stringify(ENFORCE.doc);
  const src = tempDir('square2-archive-a-');
  const dest = tempDir('square2-archive-b-');
  writeFileSync(join(src, 'r.json'), text);
  writeFileSync(join(dest, 'r.json'), text);
  assert.deepEqual(archiveReports([join(src, 'r.json')], dest, ENFORCE.sha), []);
  assert.deepEqual(readdirSync(src), [], 'the source was archived and removed');
  assert.equal(readFileSync(join(dest, 'r.json'), 'utf8'), text);
  const links = tempDir('square2-archive-c-');
  symlinkSync(join(dest, 'r.json'), join(links, 'r.json'));
  assert.deepEqual(archiveReports([join(links, 'r.json')], dest, ENFORCE.sha), []);
  assert.ok(existsSync(join(dest, 'r.json')));
  assert.ok(lstatSync(join(links, 'r.json')).isSymbolicLink(), 'the source link stays');
  const linkDir = join(tempDir('square2-archive-d-'), 'linked');
  symlinkSync(dest, linkDir);
  assert.deepEqual(archiveReports([join(linkDir, 'r.json')], dest, ENFORCE.sha), []);
  assert.equal(readFileSync(join(dest, 'r.json'), 'utf8'), text, 'the report through a linked directory stays');
});

test('boundedRun: a limit that is no safe integer of at least 1 is a RangeError at once', () => {
  /** @type {import('../../src/base/process.mjs').Run} */
  const inner = async () => ({ code: 0, signal: null, stdout: '', stderr: '' });
  for (const limit of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) assert.throws(() => boundedRun(inner, limit), RangeError, String(limit));
  assert.equal(typeof boundedRun(inner, 1), 'function');
});

test('self-test: a check that lists another id as unknown for a fixture tree fails the check (S2-ENGINE-FAILED, exit 2)', async () => {
  const g = /** @type {any} */ (engineGuardrail());
  const target = { guardrail: g, side: /** @type {const} */ ('bad'), root: tempDir('square2-fixture-') };
  const model = /** @type {any} */ ({ policy: {}, guardrails: [g] });
  await assert.rejects(judgeFixture(model, target, { findings: [], version: 'v', unknown: ['S2-OTHER-X'] }, 'pattern'), (err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED' && /lists the guardrail S2-OTHER-X as unknown, which it was not given/.test(err.message));
  assert.deepEqual(await judgeFixture(model, target, { findings: [], version: 'v', unknown: [g.id] }, 'pattern'), [`[S2-SELFTEST] ${g.id} could not be judged on .square2/fixtures/${g.id}/bad/ (the check pattern lists it as unknown) — Instead: see the notice of the check, make the guardrail cheaper to evaluate, or simplify the fixture`]);
});

test('self-test: an eslint guardrail whose bad fixture does not fire names eslint-plugin-oxlint when the repository has it', async () => {
  const root = tempDir('square2-oxlint-plugin-');
  const fixture = tempDir('square2-fixture-');
  const eslint = /** @type {any} */ ({ ...engineGuardrail(), check: { engine: 'eslint', options: { rule: 'no-console' } } });
  const pattern = /** @type {any} */ (engineGuardrail());
  const model = /** @type {any} */ ({ root, policy: {}, guardrails: [eslint] });
  /** @param {any} g */
  const line = async (g) => (await judgeFixture(model, { guardrail: g, side: 'bad', root: fixture }, { findings: [], version: 'v', unknown: [] }, g.check.engine))[0] ?? '';
  const hint = '; the repository has eslint-plugin-oxlint, which turns off the ESLint rules that Oxlint also has: check such a rule with the engine oxlint';
  assert.ok(!(await line(eslint)).includes('eslint-plugin-oxlint'));
  mkdirSync(join(root, 'node_modules', 'eslint-plugin-oxlint'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'eslint-plugin-oxlint', 'package.json'), '{ "name": "eslint-plugin-oxlint" }\n');
  assert.equal(await line(eslint), `[S2-SELFTEST] ${eslint.id} did not fire on .square2/fixtures/${eslint.id}/bad/${hint} — Instead: fix the guardrail, its engine settings or the fixture so that the bad fixture is flagged`);
  assert.ok(!(await line(pattern)).includes('eslint-plugin-oxlint'), 'only a guardrail of the engine eslint gets the hint');
});

test('S2-WROTE of a run in which no check started a program holds no clause about starters', async (t) => {
  const saved = PATTERN_TIMEOUTS.perFileMs;
  PATTERN_TIMEOUTS.perFileMs = 300;
  t.after(() => { PATTERN_TIMEOUTS.perFileMs = saved; });
  const repo = pipelineRepo({ guardrails: [{ ...engineGuardrail(), check: { engine: 'pattern', options: { pattern: '(?:a|aa)*c' } } }], edit: (m) => { m.architecture = null; }, files: { [`.square2/fixtures/${ENGINE_ID}/bad/src/a.ts`]: 'aac\n', 'src/slow.ts': `${'a'.repeat(48)}!\n` } });
  const notice = (/** @type {string} */ line) => { if (line.startsWith('[S2-PATTERN-TIMEOUT]')) writeFileSync(join(repo.root, 'src/app.ts'), 'export const app = 3;\n'); };
  const r = await pipeline(repo.root, { notice });
  assert.equal(r.exitCode, 2, shown(r));
  const wrote = r.stdout.filter((l) => l.startsWith('[S2-WROTE]'));
  assert.deepEqual(wrote.map((l) => l.split(' — ')[0]), ['[S2-WROTE] src/app.ts was changed in the checkout during check (1 path(s): src/app.ts)']);
});

test('runSelftest: a fixture program that writes into the checkout is exit 2 with S2-WROTE naming its check', async () => {
  const writer = `import { writeFileSync } from 'node:fs';\nwriteFileSync('src/app.ts', 'export const app = 4;\\n');\n${FLAG_SCRIPT}`;
  const id = 'S2-FLAG-A';
  const repo = pipelineRepo({
    guardrails: [{ ...engineGuardrail(), id, scope: ['**'], check: { engine: 'command', options: { argv: ['node', 'scripts/w.mjs', '{root}'] } } }],
    edit: (m) => { m.architecture = null; },
    files: { 'scripts/w.mjs': writer, [`.square2/fixtures/${id}/bad/flag.txt`]: 'x\n', [`.square2/fixtures/${id}/good/other.txt`]: 'x\n' },
  });
  const r = await runSelftest({ root: repo.root, today: TODAY });
  assert.equal(r.exitCode, 2, shown(r));
  assert.ok(r.stdout.some((l) => l.startsWith('[S2-WROTE] src/app.ts was changed in the checkout during check (1 path(s): src/app.ts); the checks that started a program: command')), shown(r));
});

/** A clean committed repository whose baseline entry has no finding left, and its report (exit 1, one stale entry). */
async function staleReport() {
  const repo = pipelineRepo({ guardrails: [engineGuardrail()], edit: (m) => { m.architecture = null; } });
  repo.put('src/v.ts', "import x from 'vendor';\n");
  const f = /** @type {any[]} */ ((await pipeline(repo.root)).report.findings)[0];
  repo.write('baseline', { schema_version: 2, entries: [{ fingerprint: f.fingerprint, guardrail: f.guardrail, path: f.path, subject: f.subject, count: 1 }] });
  repo.put('src/v.ts', 'export {};\n');
  const sha = repo.commit('fixed');
  const r = await pipeline(repo.root);
  return { sha, doc: /** @type {Record<string, any>} */ (JSON.parse(r.text)) };
}

test('reportProblem: stale entries, findings and planned ids that no check gives are refused; a real report with a stale entry is complete', async () => {
  const STALE = await staleReport();
  assert.equal(STALE.doc.exit_code, 1);
  assert.equal(STALE.doc.stale.length, 1);
  assert.equal(reportProblem(JSON.stringify(STALE.doc), STALE.sha), null);
  const entry = (/** @type {string} */ guardrail) => ({ fingerprint: 'a'.repeat(64), guardrail, path: 'src/a.ts', subject: 's', count: 1, found: 0 });
  /** @type {Array<[{ doc: Record<string, any>, sha: string }, (doc: Record<string, any>) => void, RegExp]>} */
  const cases = [
    [OBSERVE, (d) => { d.stale = [entry(ENGINE_ID)]; d.exit_code = 1; }, /stale entry of guardrail S2-NO-VENDOR, which is no planned guardrail in enforce/],
    [ENFORCE, (d) => { d.stale = [entry('S2-OTHER-X')]; }, /stale entry of guardrail S2-OTHER-X, which is no planned guardrail in enforce/],
    [STALE, (d) => { d.stale[0].found = d.stale[0].count; }, /finds 1 of 1, which is not stale/],
    [STALE, (d) => { d.stale[0].found = d.stale[0].count + 1; }, /finds 2 of 1, which is not stale/],
    [ENFORCE, (d) => { const g = d.guardrails[ENGINE_ID]; g.new += 1; g.hits += 1; d.findings.push(structuredClone(d.findings[0])); }, /two findings with the fingerprint [0-9a-f]{64} and the occurrence 0/],
    [ENFORCE, (d) => { d.plan.guardrails = ['S2-OTHER-X']; }, /planned guardrails that differ/],
  ];
  for (const [base, change, why] of cases) {
    const doc = structuredClone(base.doc);
    change(doc);
    assert.match(String(reportProblem(JSON.stringify(doc), base.sha)), why, why.source);
  }
});

test('archiveReports: a second source with a target name this call already wrote stays, with a line', () => {
  const text = JSON.stringify(ENFORCE.doc);
  const root = tempDir('square2-archive-same-name-');
  const dest = join(root, 'archive');
  for (const d of ['x', 'y']) {
    mkdirSync(join(root, d));
    writeFileSync(join(root, d, 'r.json'), text);
  }
  const lines = archiveReports([join(root, 'x', 'r.json'), join(root, 'y', 'r.json')], dest, ENFORCE.sha);
  assert.deepEqual(lines, [`${join(root, 'y', 'r.json')} not archived: another source of this run has the same name r.json`]);
  assert.ok(!existsSync(join(root, 'x', 'r.json')));
  assert.equal(readFileSync(join(root, 'y', 'r.json'), 'utf8'), text);
  assert.deepEqual(readdirSync(dest), ['r.json']);
});
