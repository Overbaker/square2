import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { today } from '../../src/base/clock.mjs';
import { addDays } from './dates.mjs';
import { isExpired, parseExceptions, splitByExpiry } from '../../src/model/evidence.mjs';

const DAY = 86_400_000;
const GUARDRAILS = [{ id: 'S2-R-A', state: 'enforce' }, { id: 'S2-R-B', state: 'enforce' }];

/** @param {number} ms */
const refUtcDate = (ms) => new Date(Math.floor(ms / DAY) * DAY).toISOString().slice(0, 10);

/** @param {number} minutes signed offset */
function offsetText(minutes) {
  const sign = minutes < 0 ? '-' : '+';
  const a = Math.abs(minutes);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/**
 * An exception is expired iff the UTC run date is after expires_at, for instants seen at any
 * offset from UTC-14 to UTC+14; runs in this process and in child processes with another TZ.
 */
export function runExpiryProperty() {
  const start = Date.UTC(2026, 0, 1);
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 3 * 365 * 24 * 60 }),
      fc.integer({ min: -14 * 60, max: 14 * 60 }),
      fc.integer({ min: -1, max: 1 }),
      (minuteOfRange, tzMinutes, delta) => {
        const instant = start + minuteOfRange * 60_000;
        const wall = new Date(instant + tzMinutes * 60_000).toISOString().slice(0, 16);
        const local = new Date(`${wall}:00${offsetText(tzMinutes)}`);
        assert.equal(local.getTime(), instant);

        const runDate = today({ env: {}, now: local });
        assert.equal(runDate, refUtcDate(instant));

        const expires = addDays(runDate, delta);
        const exc = { id: 'E-1', guardrail: 'S2-R-A', scope: 'src/x.ts', reason: 'r', owner: 'o', adr: 'a', created_at: addDays(expires, -30), expires_at: expires };
        const expired = isExpired(exc, runDate);
        assert.equal(expired, delta === -1);
        const parsed = parseExceptions(JSON.stringify({ schema_version: 2, exceptions: [exc] }), { guardrails: GUARDRAILS, today: runDate, maxTtlDays: 90 });
        assert.deepEqual(parsed.problems, []);
        const { live, expired: gone } = splitByExpiry(parsed.exceptions, runDate);
        assert.equal(live.length, delta === -1 ? 0 : 1);
        assert.equal(gone.length, delta === -1 ? 1 : 0);

        assert.equal(today({ env: { SQUARE2_TODAY: expires }, now: local }), expires);
      },
    ),
    { numRuns: 300 },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runExpiryProperty();
  process.stdout.write(`ok offset=${new Date(Date.UTC(2026, 5, 1)).getTimezoneOffset()}\n`);
}
