import { describe, expect, it } from 'vitest';
import { grabText, grabTime, type Grab } from './valueGrab';

const G: Grab = {
  title: 'CPU by namespace',
  tMs: Date.UTC(2026, 11, 22, 13, 5, 10),
  timeZone: 'Europe/Paris',
  rows: [
    { name: 'monitoring', value: 0.41351234567, shown: '0.414 cores' },
    { name: 'a, "b"', value: NaN, shown: 'no value' },
  ],
  lines: [],
};

describe('unit:value-grab', () => {
  it('text: the title, the time with its offset, then aligned columns with the full value', () => {
    expect(grabText(G, 'text')).toBe(
      [
        'CPU by namespace',
        '2026-12-22 14:05:10.000 +01:00',
        '',
        'series              value        shown',
        'monitoring  0.41351234567  0.414 cores',
        'a, "b"                        no value',
      ].join('\n'),
    );
  });

  it('CSV: the time in UTC on every row, names quoted, no value left empty', () => {
    expect(grabText(G, 'csv')).toBe(
      [
        'time,series,value,shown',
        '2026-12-22T13:05:10.000Z,monitoring,0.41351234567,0.414 cores',
        '2026-12-22T13:05:10.000Z,"a, ""b""",,no value',
      ].join('\n'),
    );
  });

  it('a mark without a time or rows: its lines as they are, in either format', () => {
    const g: Grab = {
      ...G,
      title: '',
      tMs: null,
      rows: [],
      lines: ['10 % – 15 %', '7,210 (24 %)'],
    };
    expect(grabText(g, 'text')).toBe('10 % – 15 %\n7,210 (24 %)');
    expect(grabText(g, 'csv')).toBe('10 % – 15 %\n7,210 (24 %)');
  });

  it('the offset west of Greenwich and in UTC', () => {
    expect(grabTime(0, 'America/New_York')).toBe('1969-12-31 19:00:00.000 -05:00');
    expect(grabTime(0, 'UTC')).toBe('1970-01-01 00:00:00.000 +00:00');
  });
});
