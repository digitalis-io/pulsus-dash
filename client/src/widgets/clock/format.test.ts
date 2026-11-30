/**
 * The clock's rows and countdown (T24 §4.3, T24-010, T24-012, T24-013; #199): `unit:clock-format`
 * at 12:34:56Z with the Context zone London (en-GB) and `unit:clock-countdown`.
 */
import { describe, expect, it } from 'vitest';
import { countdownRow, zoneRow } from './format';

const NOW = Date.UTC(2026, 10, 26, 12, 34, 56);
const CTX = 'Europe/London';
const O = { hourCycle: 'auto', seconds: false, date: true } as const;

describe('unit:clock-format', () => {
  it('Tokyo, New York, Auckland and UTC', () => {
    expect(zoneRow(NOW, { tz: 'Asia/Tokyo', label: '' }, CTX, O)).toEqual({
      tz: 'Asia/Tokyo',
      label: 'Tokyo',
      time: '21:34',
      date: 'Thu 26 Nov',
      offset: 'UTC+09:00',
      dayDiff: '',
      night: true,
      unknown: false,
    });
    expect(zoneRow(NOW, { tz: 'America/New_York', label: '' }, CTX, O)).toMatchObject({
      label: 'New York',
      time: '07:34',
      offset: 'UTC−05:00',
      night: false,
    });
    expect(zoneRow(NOW, { tz: 'Pacific/Auckland', label: '' }, CTX, O)).toMatchObject({
      time: '01:34',
      date: 'Fri 27 Nov',
      dayDiff: '+1 day',
      night: true,
    });
    expect(zoneRow(NOW, { tz: 'UTC', label: '' }, CTX, O)).toMatchObject({
      time: '12:34',
      offset: 'UTC',
      night: false,
    });
  });

  it('12-hour Tokyo, seconds, a label, the Context zone and an unknown zone', () => {
    const h12 = { ...O, hourCycle: 'h12' } as const;
    expect(zoneRow(NOW, { tz: 'Asia/Tokyo', label: '' }, CTX, h12).time).toBe('9:34 pm');
    expect(zoneRow(NOW, { tz: 'UTC', label: '' }, CTX, { ...O, seconds: true }).time).toBe(
      '12:34:56',
    );
    expect(zoneRow(NOW, { tz: 'Asia/Tokyo', label: 'Ops' }, CTX, O).label).toBe('Ops');
    expect(zoneRow(NOW, { tz: '', label: '' }, CTX, O)).toMatchObject({
      tz: CTX,
      label: 'London',
      time: '12:34',
    });
    expect(zoneRow(NOW, { tz: 'Mars/Base', label: '' }, CTX, O)).toMatchObject({
      unknown: true,
      label: 'Unknown time zone Mars/Base',
    });
  });
});

describe('unit:clock-countdown', () => {
  const row = (to: number, after: 'countUp' | 'hide' = 'countUp') =>
    countdownRow(
      NOW,
      { to: new Date(to).toISOString(), label: 'Window', after },
      'Asia/Tokyo',
      'en-GB',
      'auto',
    );

  it('before, at and after `to`', () => {
    expect(row(Date.UTC(2026, 10, 26, 14, 49, 56))?.text).toBe('in 2 h 15 min');
    expect(row(Date.UTC(2026, 10, 26, 12, 35, 38))?.text).toBe('in 42 s');
    expect(row(NOW)?.text).toBe('since 21:34 (0 s)');
    expect(row(Date.UTC(2026, 10, 26, 12, 22, 56))?.text).toBe('since 21:22 (12 min)');
    expect(row(NOW + (2 * 24 + 3) * 3_600_000)?.text).toBe('in 2 d 3 h');
    expect(row(NOW + 60_000)).toMatchObject({ label: 'Window', text: 'in 1 min' });
  });

  it('`hide` after `to` shows no row', () => {
    expect(row(Date.UTC(2026, 10, 26, 12, 22, 56), 'hide')).toBeNull();
    expect(row(NOW + 60_000, 'hide')?.text).toBe('in 1 min');
  });
});
