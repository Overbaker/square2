import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { addDays } from '../../src/base/clock.mjs';
import { baselineText, classify, grow, shrink } from '../../src/kernel/classify.mjs';
import { finalizeFindings } from '../../src/kernel/finding.mjs';
import { decide } from '../../src/kernel/report.mjs';
import { MODEL_FILES, readModelTexts } from '../../src/model/load.mjs';
import { TODAY, approval, baselineOf, exception, guardrail } from '../support/kernel-fixture.mjs';
import { parseBaseline } from '../../src/model/evidence.mjs';
import { permute } from '../support/kernel-fixture.mjs';

const RUNS = { numRuns: 300 };
const IDS = ['S2-R-A', 'S2-R-B'];
const G = IDS.map((id) => guardrail(id));
const PATHS = ['a/x.ts', 'b/y.ts', 'b/z/w.py', '.'];
const SUBJECTS = ['pg', 'ws'];
const COMBOS = IDS.flatMap((g) => PATHS.flatMap((path) => SUBJECTS.map((subject) => ({ guardrail: g, path, subject }))));
const combo = fc.integer({ min: 0, max: COMBOS.length - 1 });
const comboKey = (/** @type {number} */ i) => `${COMBOS[i].guardrail}|${COMBOS[i].path}|${COMBOS[i].subject}`;

/** @param {number[]} idx */
function toFindings(idx) {
  return finalizeFindings(idx.map((i, n) => ({ ...COMBOS[i], line: n + 1 })), G);
}

/** @param {number[]} idx */
function multiset(idx) {
  /** @type {Map<string, number>} */
  const m = new Map();
  for (const i of idx) m.set(comboKey(i), (m.get(comboKey(i)) ?? 0) + 1);
  return m;
}

/** @param {import('../../src/model/evidence.mjs').Baseline} b */
function counts(b) {
  return new Map(b.entries.map((e) => [e.fingerprint, e.count]));
}

/**
 * @param {ReturnType<typeof toFindings>} findings
 * @param {import('../../src/model/evidence.mjs').Baseline} baseline
 * @param {import('../../src/model/evidence.mjs').Exception[]} [exceptions]
 */
function classOf(findings, baseline, exceptions = []) {
  return classify({ findings, guardrails: G, baseline, exceptions, today: TODAY, judged: IDS, planned: IDS, complete: true });
}

test('P3: shrink gives a sub-multiset of the baseline; grow without an approval id returns the baseline', () => {
  fc.assert(
    fc.property(fc.array(combo, { maxLength: 20 }), fc.array(combo, { maxLength: 20 }), fc.constantFrom(undefined, null, '', 'A-9'), (bIdx, vIdx, id) => {
      const b = baselineOf(toFindings(bIdx));
      const v = toFindings(vIdx);
      const c = classOf(v, b);
      const s = shrink(b, c);
      const before = counts(b);
      const observed = counts(baselineOf(v));
      for (const e of s.entries) {
        assert.ok(e.count >= 1);
        assert.ok(e.count <= (before.get(e.fingerprint) ?? 0));
        assert.ok(e.count <= (observed.get(e.fingerprint) ?? 0));
      }
      assert.deepEqual(shrink(s, classOf(v, s)), s);
      assert.deepEqual(classOf(v, s).stale, []);
      const g = grow(b, c, { approval: id, approvals: [approval('A-0001')] });
      assert.equal(g.baseline, b);
      assert.notEqual(g.problem, null);
    }),
    RUNS,
  );
});

const exceptionGen = fc.record({
  g: fc.integer({ min: 0, max: IDS.length - 1 }),
  scope: fc.constantFrom('a/x.ts', 'b/**', 'b/*.ts', 'a/*', 'b/z/*.py'),
  offset: fc.integer({ min: -3, max: 3 }),
});

/**
 * @param {Array<{ g: number, scope: string, offset: number }>} excs
 * @returns {import('../../src/model/evidence.mjs').Exception[]}
 */
function exceptionsOf(excs) {
  return excs.map((e, n) => exception({ id: `E-${n}`, guardrail: IDS[e.g], scope: e.scope, created_at: addDays(TODAY, -10), expires_at: addDays(TODAY, e.offset) }));
}

test('P3 over states, judged subsets, partial plans, exceptions and approval ids', () => {
  fc.assert(
    fc.property(
      fc.array(combo, { maxLength: 20 }),
      fc.array(combo, { maxLength: 20 }),
      fc.tuple(...IDS.map(() => fc.constantFrom('enforce', 'observe'))),
      fc.tuple(...IDS.map(() => fc.boolean())),
      fc.boolean(),
      fc.array(exceptionGen, { maxLength: 4 }),
      fc.constantFrom(undefined, null, '', ' ', 'A-9', 'A-0001'),
      (bIdx, vIdx, states, judgedFlags, complete, excs, id) => {
        const g = IDS.map((x, i) => guardrail(x, states[i]));
        const b = baselineOf(toFindings(bIdx));
        const v = finalizeFindings(vIdx.map((i, n) => ({ ...COMBOS[i], line: n + 1 })), g);
        const judged = IDS.filter((x, i) => states[i] === 'enforce' && judgedFlags[i]);
        const exceptions = exceptionsOf(excs).filter((x) => states[IDS.indexOf(x.guardrail)] === 'enforce');
        const classOfB = (/** @type {import('../../src/model/evidence.mjs').Baseline} */ base) => classify({ findings: v, guardrails: g, baseline: base, exceptions, today: TODAY, judged, planned: IDS.filter((x, i) => states[i] === 'enforce'), complete });
        const c = classOfB(b);
        const s = shrink(b, c);
        const before = counts(b);
        for (const e of s.entries) {
          assert.ok(e.count >= 1);
          assert.ok(e.count <= (before.get(e.fingerprint) ?? 0));
        }
        assert.ok(s.entries.length <= b.entries.length);
        assert.deepEqual(classOfB(s).stale, []);
        assert.deepEqual(shrink(s, classOfB(s)), s);
        const grown = grow(b, c, { approval: id, approvals: [approval('A-0001')] });
        if (id === 'A-0001') {
          assert.equal(grown.problem, null);
          const after = counts(grown.baseline);
          for (const [fp, n] of before) assert.ok((after.get(fp) ?? 0) >= n);
          const added = [...after.values()].reduce((x, y) => x + y, 0) - [...before.values()].reduce((x, y) => x + y, 0);
          assert.equal(added, c.findings.filter((f) => f.class === 'new').length);
        } else {
          assert.equal(grown.baseline, b);
          assert.notEqual(grown.problem, null);
        }
      },
    ),
    RUNS,
  );
});

test('a baseline entry with the count n covers n occurrences; stale is the rest of the baseline', () => {
  fc.assert(
    fc.property(fc.array(combo, { maxLength: 20 }), fc.array(combo, { maxLength: 20 }), (bIdx, vIdx) => {
      const c = classOf(toFindings(vIdx), baselineOf(toFindings(bIdx)));
      const v = multiset(vIdx);
      const b = multiset(bIdx);
      let fresh = 0;
      let stale = 0;
      for (const [k, n] of v) fresh += Math.max(0, n - (b.get(k) ?? 0));
      for (const [k, n] of b) if (n > (v.get(k) ?? 0)) stale++;
      assert.equal(c.findings.filter((f) => f.class === 'new').length, fresh);
      assert.equal(c.findings.filter((f) => f.class === 'baselined').length, vIdx.length - fresh);
      assert.equal(c.stale.length, stale);
      for (const s of c.stale) assert.equal(s.found, Math.min(s.count, v.get(`${s.guardrail}|${s.path}|${s.subject}`) ?? 0));
      assert.equal(decide({ classification: c }), fresh > 0 || stale > 0 ? 1 : 0);
    }),
    RUNS,
  );
});

test('findings equal to the baseline as a multiset give exit 0', () => {
  fc.assert(
    fc.property(fc.array(combo, { maxLength: 20 }), fc.array(fc.nat(), { maxLength: 20 }), (bIdx, lines) => {
      const baseline = baselineOf(toFindings(bIdx));
      const same = baseline.entries.flatMap((e, i) => Array.from({ length: e.count }, (_, n) => ({ guardrail: e.guardrail, path: e.path, subject: e.subject, line: (lines[i] ?? 0) + n + 1 })));
      const c = classOf(finalizeFindings(same, G), baseline);
      assert.equal(decide({ classification: c }), 0);
      assert.equal(c.findings.filter((f) => f.class === 'baselined').length, same.length);
    }),
    RUNS,
  );
});

/**
 * @param {string} glob
 * @param {string} path
 * @returns {boolean}
 */
function refGlob(glob, path) {
  if (glob.endsWith('/**')) return path.startsWith(glob.slice(0, -2));
  if (glob.includes('*')) {
    const [dir, ext] = glob.split('*');
    return path.startsWith(dir) && path.endsWith(ext) && !path.slice(dir.length).includes('/');
  }
  return glob === path;
}


test('a live exception covers what its guardrail and scope match; an expired one covers nothing', () => {
  fc.assert(
    fc.property(fc.array(combo, { maxLength: 15 }), fc.array(combo, { maxLength: 15 }), fc.array(exceptionGen, { maxLength: 4 }), (vIdx, bIdx, excs) => {
      const exceptions = exceptionsOf(excs);
      const c = classOf(toFindings(vIdx), baselineOf(toFindings(bIdx)), exceptions);
      const v = multiset(vIdx);
      const b = multiset(bIdx);
      /** @type {string[]} */
      const remainder = [];
      for (const [k, n] of v) for (let i = 0; i < n - (b.get(k) ?? 0); i++) remainder.push(k);
      const live = excs.filter((e) => e.offset >= 0);
      const uncovered = remainder.filter((k) => {
        const [g, path] = k.split('|');
        return !live.some((e) => IDS[e.g] === g && refGlob(e.scope, path));
      });
      assert.equal(c.findings.filter((f) => f.class === 'new').length, uncovered.length);
      assert.equal(c.findings.filter((f) => f.class === 'excepted').length, remainder.length - uncovered.length);
      assert.deepEqual(c.expired.map((x) => x.id), exceptions.filter((_, n) => excs[n].offset < 0).map((x) => x.id).sort());
      for (const f of c.findings) {
        if (f.class !== 'excepted') continue;
        const x = exceptions.find((e) => e.id === f.exception);
        assert.ok(x && excs[Number(x.id.slice(2))].offset >= 0 && x.guardrail === f.guardrail && refGlob(x.scope, f.path));
      }
    }),
    RUNS,
  );
});

test('baselineText of a random baseline loads without a line through readModelTexts', () => {
  const segment = fc.stringMatching(/^[a-z0-9_]{1,6}$/);
  fc.assert(
    fc.property(
      fc.array(fc.record({
        g: fc.constantFrom(...IDS, 'ARCH-UNIT', 'S2-x-9'),
        path: fc.oneof(fc.constant('.'), fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join('/'))),
        subject: fc.string({ maxLength: 20 }).filter((s) => !/[\u0000-\u001f]/.test(s.replace(/\s+/gu, ' '))),
        line: fc.integer({ min: 1, max: 99 }),
      }), { maxLength: 15 }),
      (raw) => {
        const g = ['S2-R-A', 'S2-R-B', 'ARCH-UNIT', 'S2-x-9'].map((id) => guardrail(id));
        const text = baselineText(baselineOf(finalizeFindings(raw.map((r) => ({ guardrail: r.g, path: r.path, subject: r.subject, line: r.line })), g)));
        const parsed = readModelTexts({ baseline: text }, { today: TODAY });
        assert.deepEqual(parsed.diagnostics.filter((d) => d.includes(MODEL_FILES.baseline)), []);
        assert.equal(parsed.evidence.baseline.entries.reduce((n, e) => n + e.count, 0), raw.length);
      },
    ),
    RUNS,
  );
});

const unicodeText = fc.string({ unit: 'binary', maxLength: 12 }).filter((s) => !/[\u0000-\u001f]/.test(s.replace(/\s+/gu, ' ')));
const rawFinding = fc.record({
  guardrail: fc.constantFrom('S2-A-B', 'S2-C-D', 'X-1'),
  path: fc.constantFrom('a.ts', 'dir/ü.py', 'z/日本.mjs'),
  subject: fc.oneof(fc.constantFrom('pg', 'pg', 'ws'), unicodeText),
  line: fc.integer({ min: 1, max: 50 }),
});
const ROUND_TRIP_G = ['S2-A-B', 'S2-C-D', 'X-1'].map((id) => guardrail(id));

test('parseBaseline of baselineText gives the baseline back, and the text is canonical', () => {
  fc.assert(
    fc.property(fc.array(rawFinding, { maxLength: 25 }), fc.array(fc.nat(), { maxLength: 25 }), (raws, order) => {
      const b = baselineOf(finalizeFindings(raws, ROUND_TRIP_G));
      const text = baselineText(b);
      const parsed = parseBaseline(text);
      assert.deepEqual(parsed.problems, []);
      assert.deepEqual(parsed.baseline, b);
      assert.equal(baselineText(parsed.baseline), text);

      const shuffled = baselineText(baselineOf(finalizeFindings(permute(raws, order), ROUND_TRIP_G)));
      assert.equal(shuffled, text);

      const split = b.entries.flatMap((e) => Array.from({ length: e.count }, () => ({ ...e, count: 1 })));
      assert.equal(baselineText({ schema_version: 2, entries: permute(split, order) }), text);
    }),
    { numRuns: 250 },
  );
});
