import { Worker } from 'node:worker_threads';
import { formatDiagnostic } from '../../base/diagnostics.mjs';
import { sha256Hex } from '../../base/fingerprint.mjs';
import { looksSecret } from '../../base/secrets.mjs';
import { patternOptionsProblem } from '../../model/guardrails.mjs';
import { absoluteContext, engineFailed, excludesOf, optionsOf, readSource, ruleSelector } from '../engine-util.mjs';

/** @typedef {import('../index.mjs').RawFinding} RawFinding */

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_MATCHES_PER_FILE = 100;
/** Hard limit for each evaluation of one guardrail on one file; the worker thread is terminated when it is hit. */
export const PATTERN_TIMEOUTS = { perFileMs: 2000 };

/**
 * Regular expressions run in this worker so that a pathological pattern can
 * be stopped by terminating the thread.
 */
const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', (m) => {
  const out = [];
  for (const r of m.rules) {
    const t0 = Date.now();
    const matches = [];
    const absent = r.absent === null ? null : new RegExp(r.absent, r.flags);
    if (!(absent && absent.test(m.text))) {
      let n = 0;
      for (const x of m.text.matchAll(new RegExp(r.pattern, r.flags + 'g'))) {
        if (++n > m.max) break;
        matches.push([x.index || 0, x[0]]);
      }
    }
    out.push({ idx: r.idx, matches, ms: Date.now() - t0 });
  }
  parentPort.postMessage({ id: m.id, out });
});
`;

/**
 * @param {import('../index.mjs').Guardrail} guardrail
 * @returns {{ pattern: string, flags: string, absent: string | null, message: string | null }}
 */
function compile(guardrail) {
  const options = optionsOf(guardrail);
  const problem = patternOptionsProblem(options);
  if (problem) throw engineFailed(`guardrail ${guardrail.id}: ${problem}`, 'fix options.pattern (a JavaScript regex, flags imsu, no nested quantifiers)');
  const flags = typeof options.flags === 'string' ? options.flags : '';
  const pattern = /** @type {string} */ (options.pattern);
  new RegExp(pattern, `${flags}g`);
  const absent = typeof options.require_absent === 'string' ? options.require_absent : null;
  if (absent !== null) new RegExp(absent, flags);
  return { pattern, flags, absent, message: typeof options.message === 'string' ? options.message : null };
}

/**
 * One evaluation thread, restarted after a timeout.
 */
class Evaluator {
  constructor() {
    /** @type {Worker | null} */
    this.worker = null;
    this.next = 1;
  }

  /**
   * @param {{ text: string, rules: { idx: number, pattern: string, flags: string, absent: string | null }[] }} job
   * @param {number} timeoutMs
   * @returns {Promise<{ idx: number, matches: [number, string][], ms: number }[] | 'timeout'>}
   */
  run(job, timeoutMs) {
    if (!this.worker) this.worker = new Worker(WORKER_SOURCE, { eval: true });
    const worker = this.worker;
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const done = (/** @type {() => void} */ f) => {
        clearTimeout(timer);
        worker.off('message', onMessage);
        worker.off('error', onError);
        f();
      };
      const onMessage = (/** @type {any} */ m) => { if (m && m.id === id) done(() => resolve(m.out)); };
      const onError = (/** @type {unknown} */ e) => done(() => {
        this.worker = null;
        reject(engineFailed(`the pattern evaluator failed: ${e instanceof Error ? e.message : String(e)}`, 'run again; report the pattern if it fails again'));
      });
      const timer = setTimeout(() => done(() => {
        this.worker = null;
        void worker.terminate();
        resolve('timeout');
      }), timeoutMs);
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.postMessage({ id, text: job.text, rules: job.rules, max: MAX_MATCHES_PER_FILE });
    });
  }

  async close() {
    const w = this.worker;
    this.worker = null;
    if (w) await w.terminate();
  }
}

/**
 * A text check that starts no program: report every match of `options.pattern`
 * in files within scope, unless `options.require_absent` matches the same
 * file. The subject is the matched text, so fingerprints survive line moves;
 * a secret-shaped match is redacted (`<redacted>` plus a short hash).
 * Each evaluation of one guardrail on one file has its own
 * PATTERN_TIMEOUTS.perFileMs. A guardrail that times out on any file is
 * listed in `unknown` with no findings, and an `S2-PATTERN-TIMEOUT` notice;
 * the other guardrails keep their results.
 * @type {import('../index.mjs').Check}
 */
export const check = {
  name: 'pattern',
  fixtures: true,
  async check(context) {
    const ctx = absoluteContext(context);
    const excludes = excludesOf(ctx.model);
    const compiled = ctx.guardrails.map((guardrail, idx) => ({ guardrail, idx, select: ruleSelector(guardrail, excludes), ...compile(guardrail) }));
    /** @type {Map<number, RawFinding[]>} */
    const found = new Map(compiled.map((c) => [c.idx, []]));
    /** @type {Set<number>} */
    const timedOut = new Set();
    const evaluator = new Evaluator();
    const budget = PATTERN_TIMEOUTS.perFileMs;
    /** @param {number} i @param {string} path */
    const stop = (i, path) => {
      if (timedOut.has(i)) return;
      timedOut.add(i);
      found.set(i, []);
      ctx.notice(formatDiagnostic('S2-PATTERN-TIMEOUT', `guardrail ${compiled[i].guardrail.id}: over ${budget} ms on ${path}; result unknown for this run`, 'simplify options.pattern (anchor it, avoid overlapping alternatives) or narrow its scope'));
    };
    try {
      for (const path of await ctx.files()) {
        const wanted = compiled.filter((c) => !timedOut.has(c.idx) && c.select(path));
        if (wanted.length === 0) continue;
        const text = readSource(ctx.root, path);
        if (text.length > MAX_FILE_BYTES || text.includes('\0')) continue;
        const job = (/** @type {typeof wanted} */ cs) => ({ text, rules: cs.map((c) => ({ idx: c.idx, pattern: c.pattern, flags: c.flags, absent: c.absent })) });
        /** @type {{ idx: number, matches: [number, string][], ms: number }[]} */
        let res = [];
        const batch = await evaluator.run(job(wanted), budget * wanted.length);
        /** @type {typeof wanted} */
        let retry = wanted;
        if (batch !== 'timeout') {
          res = batch.filter((r) => r.ms <= budget);
          retry = wanted.length === 1 ? [] : wanted.filter((c) => batch.some((r) => r.idx === c.idx && r.ms > budget));
          for (const r of batch) if (r.ms > budget && wanted.length === 1) stop(r.idx, path);
        }
        if (batch === 'timeout' && wanted.length === 1) {
          stop(wanted[0].idx, path);
          retry = [];
        }
        for (const c of retry) {
          const one = await evaluator.run(job([c]), budget);
          if (one === 'timeout' || one.some((r) => r.ms > budget)) stop(c.idx, path);
          else res.push(...one);
        }
        for (const r of res) {
          if (timedOut.has(r.idx)) continue;
          const c = compiled[r.idx];
          const list = /** @type {RawFinding[]} */ (found.get(r.idx));
          for (const [at, match] of r.matches) {
            const line = text.slice(0, at).split('\n').length;
            const raw = match.replace(/\s+/g, ' ').trim().slice(0, 200);
            const subject = raw === '' ? c.guardrail.id : looksSecret(raw) ? `<redacted ${sha256Hex(raw).slice(0, 12)}>` : raw;
            const message = c.message !== null ? (looksSecret(c.message) ? '<redacted>' : c.message) : `matches ${looksSecret(raw) ? '<redacted>' : subject}`;
            list.push({ guardrail: c.guardrail.id, path, line, subject, message });
          }
        }
      }
    } finally {
      await evaluator.close();
    }
    return { findings: [...found.values()].flat(), version: 'builtin', unknown: [...timedOut].map((i) => compiled[i].guardrail.id).sort() };
  },
};
