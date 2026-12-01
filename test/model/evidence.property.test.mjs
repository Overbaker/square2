import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { addDays } from '../../src/base/clock.mjs';
import { parseExceptions } from '../../src/model/evidence.mjs';
import { runExpiryProperty } from '../support/expiry-property.mjs';

const RUNS = { numRuns: 300 };
const GUARDRAILS = [{ id: 'S2-R-A', state: 'enforce' }, { id: 'S2-R-B', state: 'enforce' }];
const TZ_CASES = [
  ['Pacific/Kiritimati', -840],
  ['Etc/GMT+12', 720],
];

test('an exception is expired iff the UTC run date is after expires_at, for instants seen at UTC-14 to UTC+14', () => {
  runExpiryProperty();
});

for (const [tz, offset] of TZ_CASES) {
  test(`expiry follows the UTC run date in a child process with TZ=${tz}`, () => {
    const res = spawnSync(process.execPath, [fileURLToPath(new URL('../support/expiry-property.mjs', import.meta.url))], {
      env: { ...process.env, TZ: String(tz), SQUARE2_TODAY: '' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), `ok offset=${offset}`);
  });
}

const text = fc.string({ minLength: 1, maxLength: 12, unit: 'grapheme' }).filter((s) => s.trim() !== '');
const REQUIRED = ['id', 'guardrail', 'scope', 'reason', 'owner', 'adr', 'created_at', 'expires_at'];

test('omitted fields, over-wide scopes, a future created_at and a TTL over the cap are refused; valid exceptions are kept', () => {
  fc.assert(
    fc.property(
      fc.record({
        id: fc.stringMatching(/^E-[0-9]{1,4}$/),
        guardrail: fc.constantFrom(...GUARDRAILS.map((g) => g.id)),
        dir: fc.stringMatching(/^[a-z]{1,6}$/),
        reason: text,
        owner: text,
        adr: text,
        created: fc.integer({ min: 0, max: 2000 }),
        cap: fc.integer({ min: 1, max: 180 }),
        ttlFrac: fc.double({ min: 0, max: 1, noNaN: true }),
      }),
      fc.oneof(
        fc.constant({ kind: 'none' }),
        fc.record({ kind: fc.constant('omit'), field: fc.constantFrom(...REQUIRED) }),
        fc.record({ kind: fc.constant('wide'), scope: fc.constantFrom('**', '*', '**/*', './**', '*/*', '**/**', '**/?*', '*?', '?*/**', '/**') }),
        fc.record({ kind: fc.constant('future'), ahead: fc.integer({ min: 1, max: 60 }) }),
        fc.record({ kind: fc.constant('ttl'), over: fc.integer({ min: 1, max: 400 }) }),
      ),
      (base, mutation) => {
        const runDate = addDays('2024-01-01', 2000);
        const created = addDays('2024-01-01', base.created);
        const ttl = Math.floor(base.ttlFrac * base.cap);
        /** @type {Record<string, unknown>} */
        const entry = {
          id: base.id,
          guardrail: base.guardrail,
          scope: `${base.dir}/**`,
          reason: base.reason,
          owner: base.owner,
          adr: base.adr,
          created_at: created,
          expires_at: addDays(created, ttl),
        };
        if (mutation.kind === 'omit') delete entry[/** @type {{ field: string }} */ (mutation).field];
        if (mutation.kind === 'wide') entry.scope = /** @type {{ scope: string }} */ (mutation).scope;
        if (mutation.kind === 'future') {
          entry.created_at = addDays(runDate, /** @type {{ ahead: number }} */ (mutation).ahead);
          entry.expires_at = addDays(/** @type {string} */ (entry.created_at), ttl);
        }
        if (mutation.kind === 'ttl') entry.expires_at = addDays(created, base.cap + /** @type {{ over: number }} */ (mutation).over);

        const res = parseExceptions(JSON.stringify({ schema_version: 2, exceptions: [entry] }), { guardrails: GUARDRAILS, today: runDate, maxTtlDays: base.cap });
        if (mutation.kind === 'none') {
          assert.deepEqual(res.problems, []);
          assert.equal(res.exceptions.length, 1);
        } else {
          assert.equal(res.exceptions.length, 0);
          assert.equal(res.problems.length, 1, res.problems.join(' | '));
          const problem = /** @type {string} */ (res.problems[0]);
          if (mutation.kind === 'omit') {
            assert.equal(problem, `/exceptions/0 lacks required property "${/** @type {{ field: string }} */ (mutation).field}"`);
          } else {
            assert.ok(problem.startsWith(`exception ${base.id} `), problem);
          }
          if (mutation.kind === 'future') {
            assert.ok(problem.includes('created_at is in the future'), problem);
          }
        }
      },
    ),
    RUNS,
  );
});
