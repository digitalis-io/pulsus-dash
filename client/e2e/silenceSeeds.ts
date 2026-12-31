/** Silences for the stub (`pulsus-dash.stub.silences`): one of each kind around `T`, for the goldens and the keyboard script. */
import type { Page } from '@playwright/test';
import { T } from './helpers.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const repeat = (r: object) => ({
  repeat: {
    zone: 'Europe/London',
    unit: 'day',
    every: 1,
    start: '02:00',
    end: '04:00',
    endDay: 0,
    firstDay: '2026-11-01',
    lastDay: '2027-02-28',
    ...r,
  },
});
const label = (name: string, ...values: string[]) => ({
  conditions: [{ label: name, op: 'is', values }],
});

export const SEEDS = [
  {
    uid: 'disk',
    scope: { rules: ['disk-full'] },
    schedule: { from: T - 52 * MIN, until: T + 8 * MIN },
    reason: 'Disk is being replaced',
  },
  {
    uid: 'backup',
    scope: label('queue', 'invoices', 'refunds'),
    schedule: repeat({ start: '12:00', end: '14:30' }),
    reason: 'Backup window',
    by: 'Jo Lindqvist',
  },
  {
    uid: 'network',
    scope: label('region', 'us-east'),
    schedule: { from: T + 20 * HOUR, until: T + 23 * HOUR },
    reason: 'Network work in the building',
    by: 'Sam Okafor',
  },
  {
    uid: 'patch',
    scope: label('host', 'web-02', 'web-05', 'web-11', 'web-26'),
    schedule: repeat({ unit: 'week', weekdays: ['sat'] }),
    reason: 'Weekly patching',
  },
  {
    uid: 'load',
    scope: { boards: ['gone'] },
    schedule: repeat({
      zone: 'Asia/Tokyo',
      unit: 'month',
      nth: { week: 1, weekday: 'sun' },
      start: '06:00',
      end: '10:00',
    }),
    reason: 'Load test',
    by: 'Mina Park',
  },
  {
    uid: 'racks',
    scope: { rules: ['error-rate'] },
    schedule: { from: T - 5 * HOUR, until: T - 3 * HOUR },
    reason: 'Moving racks',
    endedAt: T - 4 * HOUR,
  },
] as const;

export async function seedSilences(page: Page, seeds: readonly object[] = SEEDS): Promise<void> {
  await page.addInitScript((s) => {
    localStorage.setItem('pulsus-dash.stub.silences', s);
  }, JSON.stringify(seeds));
}
