import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ToolError, formatFinding } from '../../src/base/diagnostics.mjs';
import { decide, githubAnnotations, guardrailStats, markdownSummary, outputLines, serializeReport } from '../../src/kernel/report.mjs';
import { baselineOf, exception, guardrail, permute, reportErrors, reportOf, run } from '../support/kernel-fixture.mjs';
import { classify } from '../../src/kernel/classify.mjs';
import { TODAY } from '../support/kernel-fixture.mjs';

const VENDOR = 'S2-DEP-VENDOR';
const OBSERVED = 'S2-NEW-RULE';

test('spec line format example', () => {
  assert.equal(formatFinding({ guardrail: VENDOR, path: 'apps/x.ts', line: 3, message: 'imports pg', instead: 'use the platform adapters' }),
    '[S2-DEP-VENDOR] apps/x.ts:3 imports pg — Instead: use the platform adapters');
  assert.equal(formatFinding({ guardrail: 'S2-A-B', path: 'p', line: null, message: 'm', instead: 'i' }), '[S2-A-B] p m — Instead: i');
});

test('decide exit codes', () => {
  assert.equal(decide({}), 0);
  assert.equal(decide({ diagnostics: ['[S2-SELFTEST] X-Y did not fire — Instead: fix'] }), 2);
  assert.equal(decide({ unknown: [VENDOR] }), 2);
  const g = [guardrail(VENDOR, 'enforce', 'use adapters')];
  const raw = [{ guardrail: VENDOR, path: 'a.ts', subject: 'pg', line: 2, message: 'imports pg' }];
  const r = run({ raw, guardrails: g });
  assert.equal(r.exit, 1);
  assert.deepEqual(outputLines(r.classification).stdout, ['[S2-DEP-VENDOR] a.ts:2 imports pg — Instead: use adapters']);
  assert.equal(decide({ diagnostics: ['[S2-WROTE] a — Instead: b'], classification: r.classification }), 2);
  assert.equal(run({ raw, guardrails: g, baseline: baselineOf(r.findings) }).exit, 0);
});

test('report, annotations and summary', () => {
  const g = [guardrail(VENDOR, 'enforce', 'use adapters'), guardrail(OBSERVED, 'observe', 'later'), guardrail('S2-OTHER-X')];
  const r = run({
    raw: [
      { guardrail: VENDOR, path: 'a,b:c.ts', subject: 'pg', line: 2, message: '50% done' },
      { guardrail: OBSERVED, path: 'd.ts', subject: 'x' },
    ],
    guardrails: g,
  });
  const report = reportOf(r.classification, g);
  assert.deepEqual(reportErrors(report), []);
  const text = serializeReport(report);
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), Object.keys(parsed).sort());
  assert.equal(parsed.schema_version, 2);
  assert.equal(parsed.exit_code, 1);
  assert.deepEqual(parsed.guardrails['S2-OTHER-X'], { state: 'enforce', hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0, unknown: false });
  assert.deepEqual(parsed.guardrails[OBSERVED], { state: 'observe', hits: 1, new: 0, baselined: 0, excepted: 0, advisory: 1, unknown: false });
  assert.deepEqual(parsed.plan, { mode: 'all', only: [], guardrails: [VENDOR, OBSERVED, 'S2-OTHER-X'].sort() });
  assert.equal(parsed.policy, null);
  assert.ok(text.endsWith('}\n'));
  const ann = githubAnnotations(r.classification);
  assert.deepEqual(ann, [
    '::error file=a%2Cb%3Ac.ts,line=2,title=S2-DEP-VENDOR::[S2-DEP-VENDOR] a,b:c.ts:2 50%25 done — Instead: use adapters',
    '::warning file=d.ts,title=S2-NEW-RULE::advisory [S2-NEW-RULE] d.ts — Instead: later',
  ]);
  const stats = guardrailStats(r.classification, g, []);
  const md = markdownSummary({ exitCode: r.exit, stats, lines: outputLines(r.classification).stdout });
  assert.match(md, /\| S2-DEP-VENDOR \| enforce \| 1 \| 1 \| 0 \| 0 \| 0 \| no \|/);
  assert.match(md, /\| S2-NEW-RULE \| observe \| 1 \| 0 \| 0 \| 0 \| 1 \| no \|/);
  assert.match(md, /exit 1/);
});

test('a guardrail that a check could not judge is unknown and exits 2', () => {
  const g = [guardrail(VENDOR)];
  const r = run({ raw: [], guardrails: g, unknown: [VENDOR] });
  assert.equal(r.exit, 2);
  const report = reportOf(r.classification, g, { unknown: [VENDOR] });
  assert.deepEqual(reportErrors(report), []);
  assert.equal(report.exit_code, 2);
  assert.equal(/** @type {any} */ (report.guardrails)[VENDOR].unknown, true);
});

test('excepted findings carry the exception; expired exceptions are listed by id', () => {
  const g = [guardrail(VENDOR)];
  const r = run({
    raw: [{ guardrail: VENDOR, path: 'apps/legacy/a.ts', subject: 'pg' }],
    guardrails: g,
    exceptions: [exception({ id: 'E-2', scope: 'apps/**' }), exception({ id: 'E-1', expires_at: '2026-11-01' })],
  });
  const report = /** @type {any} */ (reportOf(r.classification, g));
  assert.deepEqual(reportErrors(report), []);
  assert.equal(report.findings[0].class, 'excepted');
  assert.equal(report.findings[0].exception, 'E-2');
  assert.deepEqual(report.expired_exceptions, ['E-1']);
  assert.equal(report.exit_code, 0);
});

test('a judge report holds the policy verdict', () => {
  const g = [guardrail(VENDOR)];
  const r = run({ raw: [], guardrails: g });
  const policy = { base: 'a'.repeat(40), head: 'b'.repeat(40), merged_tree: 'c'.repeat(40), adoption: false, changes: /** @type {Array<[string, unknown, unknown]>} */ ([['policy.protected', ['x/**'], null], ['guardrails.S2-X.state', 'enforce', 'observe']]), digest: 'd'.repeat(64), approval: null };
  const report = /** @type {any} */ (reportOf(r.classification, g, { command: 'judge', policy, exit_code: 1, base_sha: 'a'.repeat(40) }));
  assert.deepEqual(reportErrors(report), []);
  assert.equal(report.exit_code, 1);
  assert.deepEqual(report.policy.changes.map((/** @type {unknown[]} */ c) => c[0]), ['guardrails.S2-X.state', 'policy.protected']);
  assert.ok(reportErrors({ ...report, policy: { ...report.policy, extra: 1 } }).length > 0);
  assert.ok(reportErrors({ ...report, command: 'run' }).length > 0);
});

test('the schema refuses unknown keys and an exception on a finding that is not excepted', () => {
  const g = [guardrail(VENDOR)];
  const r = run({ raw: [{ guardrail: VENDOR, path: 'a.ts', subject: 'pg', line: 1 }], guardrails: g });
  const report = /** @type {any} */ (reportOf(r.classification, g));
  assert.deepEqual(reportErrors(report), []);
  assert.ok(reportErrors({ ...report, extra: true }).length > 0);
  assert.ok(reportErrors({ ...report, findings: [{ ...report.findings[0], exception: 'E-1' }] }).length > 0);
  assert.ok(reportErrors({ ...report, findings: [{ ...report.findings[0], class: 'excepted' }] }).length > 0);
  assert.ok(reportErrors({ ...report, guardrails: { [VENDOR]: { ...report.guardrails[VENDOR], extra: 0 } } }).length > 0);
  assert.ok(reportErrors({ ...report, tool: { version: '0.2.0', name: 'x' } }).length > 0);
  assert.ok(reportErrors({ ...report, model_digest: 'abc' }).length > 0);
  assert.deepEqual(reportErrors({ ...report, engine_versions: { anything: '1' } }), []);
});

test('Same tree twice: the same bytes for any order of the input', () => {
  const g = [guardrail(VENDOR), guardrail(OBSERVED, 'observe'), guardrail('S2-OTHER-X')];
  const raw = [
    { guardrail: VENDOR, path: 'a.ts', subject: 'pg', line: 2 },
    { guardrail: VENDOR, path: 'a.ts', subject: 'pg', line: 7 },
    { guardrail: OBSERVED, path: 'b.ts', subject: 'x', line: 1 },
    { guardrail: 'S2-OTHER-X', path: 'c.ts', subject: 'y' },
  ];
  const baseline = baselineOf(run({ raw: raw.slice(0, 1), guardrails: g }).findings);
  const bytes = (/** @type {number[]} */ keys) => {
    const r = run({ raw: permute(raw, keys), guardrails: permute(g, keys), baseline, exceptions: permute([exception({ id: 'E-1', guardrail: 'S2-OTHER-X', scope: 'c.ts' }), exception({ id: 'E-0', guardrail: VENDOR, scope: 'z/**', expires_at: '2026-01-01' })], keys) });
    return serializeReport(reportOf(r.classification, permute(g, keys), {
      engine_versions: Object.fromEntries(permute([['pattern', '1'], ['ruff', '2']], keys)),
      plan: { mode: 'only', only: permute(['S2-*', 'ARCH-*'], keys) },
      diagnostics: [],
    }));
  };
  assert.equal(bytes([0, 1, 2, 3]), bytes([3, 1, 0, 2]));
  assert.equal(bytes([1, 0]), bytes([5, 4, 3, 2, 1, 0]));
});

test('Message with a newline: every printed line is one line', () => {
  const g = [guardrail(VENDOR, 'enforce', 'fix\nit'), guardrail(OBSERVED, 'observe')];
  const r = run({
    raw: [
      { guardrail: VENDOR, path: 'a.ts', subject: 'pg', message: 'line one\nline two' },
      { guardrail: OBSERVED, path: 'b.ts', subject: 'x', message: 'a\r\nb\u2028c', instead: 'x\ny' },
    ],
    guardrails: g,
  });
  const { stdout, stderr } = outputLines(r.classification);
  assert.deepEqual(stdout, ['[S2-DEP-VENDOR] a.ts line one line two — Instead: fix it']);
  assert.deepEqual(stderr, ['advisory [S2-NEW-RULE] b.ts a b c — Instead: x y']);
  const report = /** @type {any} */ (reportOf(r.classification, g));
  assert.deepEqual(reportErrors(report), []);
  for (const f of report.findings) assert.doesNotMatch(`${f.message}${f.instead}`, /[\n\r\u2028\u2029]/);
});

test('guardrailStats refuses a finding it cannot count and never invents a row', () => {
  const g = [guardrail(VENDOR), guardrail(OBSERVED, 'observe')];
  const r = run({ raw: [{ guardrail: VENDOR, path: 'a.ts', subject: 'pg' }, { guardrail: OBSERVED, path: 'b.ts', subject: 'x' }], guardrails: g });
  const engineFailed = (/** @type {unknown} */ err) => err instanceof ToolError && err.code === 'S2-ENGINE-FAILED';
  assert.throws(() => guardrailStats(r.classification, [], []), engineFailed);
  assert.throws(() => guardrailStats(r.classification, [g[0]], []), engineFailed);
  const advisoryInEnforce = { ...r.classification, findings: r.classification.findings.map((f) => ({ ...f, class: /** @type {const} */ ('advisory') })) };
  assert.throws(() => guardrailStats(advisoryInEnforce, g, []), engineFailed);
  for (const cls of /** @type {const} */ (['new', 'baselined', 'excepted'])) {
    const inObserve = { ...r.classification, findings: r.classification.findings.filter((f) => f.guardrail === OBSERVED).map((f) => ({ ...f, class: cls })) };
    assert.throws(() => guardrailStats(inObserve, g, []), engineFailed, cls);
  }
  assert.deepEqual(Object.keys(guardrailStats(r.classification, g, [])), [VENDOR, OBSERVED]);
  assert.deepEqual(Object.keys(guardrailStats({ findings: [], stale: [], expired: [] }, [], [])), []);
});

test('a check report has no policy, and the schema refuses one', () => {
  const g = [guardrail(VENDOR)];
  const r = run({ raw: [], guardrails: g });
  const policy = { base: 'a'.repeat(40), head: 'b'.repeat(40), merged_tree: 'c'.repeat(40), adoption: true, changes: [], digest: null, approval: null };
  const check = /** @type {any} */ (reportOf(r.classification, g, { command: 'check', policy }));
  assert.equal(check.policy, null);
  assert.deepEqual(reportErrors(check), []);
  assert.ok(reportErrors({ ...check, policy }).length > 0);
  const judge = /** @type {any} */ (reportOf(r.classification, g, { command: 'judge', policy }));
  assert.deepEqual(judge.policy, policy);
  assert.deepEqual(reportErrors(judge), []);
  assert.deepEqual(reportErrors({ ...judge, policy: null }), []);
});

test('guardrailStats has no prototype collisions', () => {
  const g = [guardrail('toString'), guardrail('S2-A-B')];
  const c = classify({ findings: [], guardrails: g, baseline: { schema_version: 2, entries: [] }, exceptions: [], today: TODAY, judged: [], planned: [], complete: true });
  const stats = guardrailStats(c, g, []);
  assert.deepEqual(Object.keys(stats), ['S2-A-B', 'toString']);
  assert.deepEqual(stats.toString, { state: 'enforce', hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0, unknown: false });
  const p = [guardrail('__proto__'), guardrail('S2-A-B')];
  const pc = classify({ findings: [], guardrails: p, baseline: { schema_version: 2, entries: [] }, exceptions: [], today: TODAY, judged: [], planned: [], complete: true });
  const pstats = guardrailStats(pc, p, []);
  assert.deepEqual(Object.keys(pstats), ['S2-A-B', '__proto__']);
  assert.ok(Object.hasOwn(pstats, '__proto__'));
  assert.equal(Object.getPrototypeOf(pstats), Object.prototype);
  assert.deepEqual(Object.getOwnPropertyDescriptor(pstats, '__proto__')?.value, { state: 'enforce', hits: 0, new: 0, baselined: 0, excepted: 0, advisory: 0, unknown: false });
});
