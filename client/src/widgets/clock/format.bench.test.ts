/**
 * `bench:clock-tick` (T24 §10, report only; #199): one tick of 20 clocks × 12 zones, every row
 * formatted afresh after the formats are warm. The time is printed; no threshold fails the run.
 */
import { describe, expect, it } from 'vitest';
import { zoneRow } from './format';

const ZONES = [
  'UTC',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Tokyo',
  'Asia/Kolkata',
  'Australia/Sydney',
  'Pacific/Auckland',
  'America/New_York',
  'America/Chicago',
  'America/Los_Angeles',
  'America/Sao_Paulo',
  'Africa/Johannesburg',
].map((tz) => ({ tz, label: '' }));
const O = { hourCycle: 'auto', seconds: true, date: true } as const;

describe('bench:clock-tick', () => {
  it('20 clocks × 12 zones (report only)', () => {
    const now = Date.UTC(2026, 10, 26, 12, 34, 56);
    for (const z of ZONES) zoneRow(now, z, 'UTC', O);
    const ticks: number[] = [];
    for (let k = 1; k <= 20; k++) {
      const t0 = performance.now();
      for (let c = 0; c < 20; c++) for (const z of ZONES) zoneRow(now + k * 1_000, z, 'UTC', O);
      ticks.push(performance.now() - t0);
    }
    ticks.sort((a, b) => a - b);
    const median = ticks[Math.floor(ticks.length / 2)] ?? NaN;
    console.info(`bench:clock-tick median ${median.toFixed(2)} ms per tick (target 2 ms)`);
    expect(Number.isFinite(median)).toBe(true);
  });
});
