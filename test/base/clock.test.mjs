import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { ClockError, daysBetween, epochDay, isIsoDate, today, utcDate } from '../../src/base/clock.mjs';
import { addDays } from '../support/dates.mjs';

test('SQUARE2_TODAY overrides, else UTC date', () => {
  assert.equal(today({ env: { SQUARE2_TODAY: '2026-12-02' } }), '2026-12-02');
  assert.equal(today({ env: {}, now: new Date('2026-12-01T23:30:00-05:00') }), '2026-12-02');
  assert.equal(today({ env: { SQUARE2_TODAY: '' }, now: new Date('2026-12-01T12:00:00Z') }), '2026-12-01');
  assert.throws(() => today({ env: { SQUARE2_TODAY: '2026-02-30' } }), ClockError);
});

test('dates: validation and arithmetic', () => {
  assert.equal(isIsoDate('2028-02-29'), true);
  assert.equal(isIsoDate('2026-02-29'), false);
  assert.equal(isIsoDate('2026-1-01'), false);
  assert.equal(isIsoDate(20260101), false);
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(daysBetween('2026-01-01', '2027-01-01'), 365);
  assert.equal(epochDay('1970-01-02'), 1);
  assert.throws(() => epochDay('x'), ClockError);
  assert.throws(() => utcDate(new Date(NaN)), ClockError);
});

const offsetText = (/** @type {number} */ m) => `${m < 0 ? '-' : '+'}${String(Math.floor(Math.abs(m) / 60)).padStart(2, '0')}:${String(Math.abs(m) % 60).padStart(2, '0')}`;

test('the run date is the UTC date of the instant, whatever its offset; addDays and SQUARE2_TODAY agree', () => {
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
        assert.equal(runDate, new Date(instant).toISOString().slice(0, 10));
        const expires = addDays(runDate, delta);
        assert.equal(daysBetween(runDate, expires), delta);
        assert.equal(today({ env: { SQUARE2_TODAY: expires }, now: local }), expires);
      },
    ),
    { numRuns: 300 },
  );
});
