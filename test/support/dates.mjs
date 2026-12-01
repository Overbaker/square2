import { epochDay } from '../../src/base/clock.mjs';

/**
 * @param {string} date
 * @param {number} days
 * @returns {string}
 */
export function addDays(date, days) {
  return new Date((epochDay(date) + days) * 86_400_000).toISOString().slice(0, 10);
}
