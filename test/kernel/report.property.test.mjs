import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { addDays } from '../../src/base/clock.mjs';
import { findingPath, sha256Hex } from '../../src/base/fingerprint.mjs';
import { classify } from '../../src/kernel/classify.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { decide, githubAnnotations, guardrailStats, outputLines, serializeReport } from '../../src/kernel/report.mjs';
import { TODAY, baselineOf, exception, guardrail, permute, reportErrors, reportOf } from '../support/kernel-fixture.mjs';

const RUNS = { numRuns: 300 };
const LINE = /^(?:advisory )?\[[^\]\n]+\] [^\n]+ — Instead: [^\n]+$/;
const BREAKS = /[\n\r\u2028\u2029\u0085]/;
const IDS = ['S2-R-A', 'S2-R-B', 'S2-R-C'];

const nasty = fc.oneof(
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.array(fc.constantFrom('\n', '\r\n', '\u2028', ' — Instead: ', '日本', '😀', '\t', '\\', '', ' ', ']', '['), { maxLength: 8 }).map((a) => a.join('')),
);
const guardrailId = fc.stringMatching(/^[A-Za-z0-9]{1,4}(-[A-Za-z0-9]{1,4}){1,3}$/);

test('every printed finding and stale entry is one line of the stated form', () => {
  fc.assert(
    fc.property(guardrailId, nasty, nasty, nasty, nasty, fc.option(fc.integer({ min: 1, max: 9999 }), { nil: undefined }), fc.constantFrom('enforce', 'observe'), (id, path, subject, message, instead, line, state) => {
      let safePath = 'p';
      try { safePath = findingPath(path); } catch { safePath = 'p'; }
      const safeSubject = /[\u0000-\u001f]/.test(subject.replace(/\s+/gu, ' ')) ? 's' : subject;
      const g = [guardrail(id, state, instead)];
      const findings = finalizeFindings([{ guardrail: id, path: safePath, subject: safeSubject, message, line }], g);
      const c = classify({ findings, guardrails: g, baseline: { schema_version: 2, entries: [] }, exceptions: [], today: TODAY, judged: state === 'enforce' ? [id] : [], planned: state === 'enforce' ? [id] : [], complete: true });
      const stale = { fingerprint: sha256Hex(path), guardrail: id, path, subject, count: 2, found: 1 };
      const { stdout, stderr } = outputLines({ findings: c.findings, stale: [stale] });
      assert.equal(stdout.length + stderr.length, 2);
      for (const l of [...stdout, ...stderr]) {
        assert.match(l, LINE);
        assert.doesNotMatch(l, BREAKS);
      }
      for (const a of githubAnnotations({ findings: c.findings, stale: [stale] })) assert.doesNotMatch(a, BREAKS);
      assert.deepEqual(reportErrors(reportOf(c, g)), []);
    }),
    RUNS,
  );
});

const raw = fc.record({
  guardrail: fc.constantFrom(...IDS),
  path: fc.constantFrom('a/x.ts', 'a/y.ts', 'b/z.py', '.'),
  subject: fc.constantFrom('pg', 'ws', 'eslint-disable'),
  line: fc.integer({ min: 1, max: 30 }),
});
const exc = fc.record({
  guardrail: fc.constantFrom(...IDS),
  scope: fc.constantFrom('a/**', 'a/x.ts', 'b/*.py'),
  offset: fc.integer({ min: -2, max: 2 }),
  pinned: fc.boolean(),
});
const states = fc.tuple(...IDS.map(() => fc.constantFrom('enforce', 'observe')));

/**
 * @param {Array<{ guardrail: string, scope: string, offset: number, pinned: boolean }>} excs
 * @param {string[]} stateList
 */
function exceptionsFor(excs, stateList) {
  return excs
    .filter((e) => stateList[IDS.indexOf(e.guardrail)] === 'enforce')
    .map((e, i) => exception({ id: `E-${i}`, guardrail: e.guardrail, scope: e.scope, created_at: addDays(TODAY, -5), expires_at: addDays(TODAY, e.offset), ...(e.pinned ? { fingerprint: sha256Hex(`${e.guardrail}\0a/x.ts\0pg`) } : {}) }));
}

/**
 * @param {Array<{ guardrail: string, path: string, subject: string, line: number }>} vRaw
 * @param {Array<{ guardrail: string, path: string, subject: string, line: number }>} bRaw
 * @param {Array<{ guardrail: string, scope: string, offset: number, pinned: boolean }>} excs
 * @param {string[]} stateList
 */
function scenario(vRaw, bRaw, excs, stateList) {
  const g = IDS.map((id, i) => guardrail(id, stateList[i]));
  const findings = finalizeFindings(vRaw, g);
  const baseline = baselineOf(finalizeFindings(bRaw, g));
  const c = classify({
    findings,
    guardrails: g,
    baseline,
    exceptions: exceptionsFor(excs, stateList),
    today: TODAY,
    judged: g.filter((x) => x.state === 'enforce').map((x) => x.id),
    planned: g.filter((x) => x.state === 'enforce').map((x) => x.id),
    complete: true,
  });
  return { g, findings, baseline, c };
}

test('P4: hits = new + baselined + excepted + advisory; advisory only in observe; the hits sum to the findings', () => {
  fc.assert(
    fc.property(fc.array(raw, { maxLength: 30 }), fc.array(raw, { maxLength: 30 }), fc.array(exc, { maxLength: 4 }), states, (vRaw, bRaw, excs, stateList) => {
      const { g, findings, c } = scenario(vRaw, bRaw, excs, stateList);
      const stats = guardrailStats(c, g, []);
      assert.deepEqual(Object.keys(stats), [...IDS].sort());
      let total = 0;
      for (const [id, s] of Object.entries(stats)) {
        assert.equal(s.hits, s.new + s.baselined + s.excepted + s.advisory);
        assert.equal(s.state, g.find((x) => x.id === id)?.state);
        if (s.advisory > 0) assert.equal(s.state, 'observe');
        if (s.state === 'observe') assert.equal(s.hits, s.advisory);
        total += s.hits;
      }
      assert.equal(total, findings.length);
      assert.equal(c.findings.length, findings.length);
    }),
    RUNS,
  );
});

test('P5: without a diagnostic, exit 1 exactly when a finding is new or an entry is stale; observe never raises the exit code', () => {
  fc.assert(
    fc.property(fc.array(raw, { maxLength: 30 }), fc.array(raw, { maxLength: 30 }), fc.array(exc, { maxLength: 4 }), states, fc.integer({ min: 0, max: IDS.length - 1 }), (vRaw, bRaw, excs, stateList, flip) => {
      const { c } = scenario(vRaw, bRaw, excs, stateList);
      const exit = decide({ diagnostics: [], unknown: [], classification: c });
      const failing = c.findings.some((f) => f.class === 'new') || c.stale.length > 0;
      assert.equal(exit, failing ? 1 : 0);
      assert.equal(decide({ diagnostics: ['[S2-MODEL] x — Instead: y'], classification: c }), 2);

      const id = IDS[flip];
      const enforced = [...stateList];
      enforced[flip] = 'enforce';
      const observed = [...stateList];
      observed[flip] = 'observe';
      const vOnly = vRaw.filter((r) => r.guardrail === id);
      const bOthers = bRaw.filter((r) => r.guardrail !== id);
      const asEnforce = scenario(vRaw, bOthers, excs, enforced).c;
      const asObserve = scenario(vRaw, bOthers, excs, observed).c;
      assert.ok(decide({ classification: asObserve }) <= decide({ classification: asEnforce }));
      assert.equal(asObserve.findings.filter((f) => f.guardrail === id && f.class !== 'advisory').length, 0);
      assert.equal(asObserve.stale.filter((s) => s.guardrail === id).length, 0);
      const others = scenario(vRaw.filter((r) => r.guardrail !== id), bOthers, excs, observed).c;
      assert.equal(decide({ classification: asObserve }), decide({ classification: others }));
      assert.equal(asObserve.findings.filter((f) => f.class === 'advisory' && f.guardrail === id).length, vOnly.length);
    }),
    RUNS,
  );
});

test('the report is byte-equal for any order of the input, and it passes the schema', () => {
  fc.assert(
    fc.property(
      fc.array(fc.array(raw, { maxLength: 10 }), { minLength: 1, maxLength: 4 }),
      fc.array(raw, { maxLength: 20 }),
      fc.array(exc, { maxLength: 4 }),
      states,
      fc.array(fc.nat(), { minLength: 1, maxLength: 40 }),
      fc.array(fc.nat(), { minLength: 1, maxLength: 40 }),
      fc.boolean(),
      (checks, bRaw, excs, stateList, order1, order2, narrowed) => {
        const make = (/** @type {number[]} */ order) => {
          const g = permute(IDS.map((id, i) => guardrail(id, stateList[i])), order);
          const findings = finalizeFindings(permute(checks.map((a) => permute(a, order)), order).flat(), g);
          const c = classify({
            findings,
            guardrails: g,
            baseline: baselineOf(finalizeFindings(permute(bRaw, order), g)),
            exceptions: permute(exceptionsFor(excs, stateList), order),
            today: TODAY,
            judged: permute(g.filter((x) => x.state === 'enforce').map((x) => x.id), order),
            planned: permute(g.filter((x) => x.state === 'enforce').map((x) => x.id), order),
            complete: !narrowed,
          });
          return reportOf(c, g, {
            plan: { mode: narrowed ? 'only' : 'all', only: narrowed ? permute(['S2-R-*', 'S2-*'], order) : [] },
            engine_versions: Object.fromEntries(permute([['ruff', '0.16.6'], ['depcruise', '17.0.0'], ['eslint', '9.0.0']], order)),
            diagnostics: permute(narrowed ? ['[S2-TOOL] b — Instead: c', '[S2-EOL] a — Instead: b'] : [], order),
          });
        };
        const a = make(order1);
        const b = make(order2);
        assert.deepEqual(reportErrors(a), []);
        assert.equal(serializeReport(a), serializeReport(b));
        const parsed = JSON.parse(serializeReport(a));
        assert.equal(parsed.findings.length, checks.flat().length);
        let hits = 0;
        for (const s of Object.values(parsed.guardrails)) hits += /** @type {{ hits: number }} */ (s).hits;
        assert.equal(hits, checks.flat().length);
        assert.equal(parsed.exit_code, narrowed ? 2 : decide({ classification: { findings: parsed.findings, stale: parsed.stale } }));
      },
    ),
    RUNS,
  );
});
