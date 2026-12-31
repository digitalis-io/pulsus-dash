import { describe, expect, it } from 'vitest';
import { saveLabel } from './label';
import { newWhen, withStart, withUnit, withWeekday } from './when';
import { everyText, longText, momentText, windowText, zoneText } from './words';
import { DAY, HOUR, MIN } from './zoned';

const NOW = Date.UTC(2026, 11, 31, 7, 10);
const Z = 'Asia/Tokyo';

describe('unit:silence-words', () => {
  it('says how long', () => {
    const texts = [
      10,
      8 * MIN,
      60 * MIN,
      83 * MIN,
      90 * MIN,
      150 * MIN,
      5 * HOUR,
      27 * HOUR + 5 * MIN,
      2 * DAY + 4 * HOUR,
      9 * DAY,
    ];
    expect(texts.map(longText)).toEqual([
      '1 min',
      '8 min',
      '1 h',
      '1 h 23 min',
      '1 h 30 min',
      '2 h 30 min',
      '5 h',
      '27 h 5 min',
      '2 d 4 h',
      '9 d',
    ]);
  });
  it('says when, in the person’s zone', () => {
    expect(momentText(NOW + HOUR, NOW, Z)).toBe('17:10');
    expect(momentText(NOW + 16 * HOUR, NOW, Z)).toBe('08:10 tomorrow');
    expect(windowText({ start: NOW + 2 * DAY, end: NOW + 2 * DAY + 12 * HOUR }, NOW, Z)).toBe(
      'Sat 2 Jan 16:10 to 04:10',
    );
    expect(windowText({ start: NOW, end: NOW + 3 * DAY }, NOW, Z)).toBe(
      'Today 16:10 to 16:10 Sun 3 Jan',
    );
    // A year away it says which.
    expect(momentText(NOW + 300 * DAY, NOW, Z)).toBe('16:10 Wed 27 Oct 2027');
    expect(zoneText('America/New_York')).toBe('New York time');
    expect(zoneText('UTC')).toBe('UTC');
  });
  it('says how often', () => {
    const week = withUnit(newWhen(Z), 'week', NOW);
    const every = (w: typeof week): string => (w.repeat === null ? '' : everyText(w.repeat));
    expect(every(week)).toBe('Every Thursday');
    expect(every(withWeekday(withWeekday(week, 0), 6))).toBe('Every Mon, Thu, Sun');
    expect(every(withUnit(week, 'month', NOW))).toBe('Every month, day 31');
    expect(saveLabel(week, NOW)).toBe('Silence every Thursday');
    expect(saveLabel(newWhen(Z), NOW)).toBe('Silence until 17:10');
    expect(saveLabel(withStart(newWhen(Z), NOW + DAY, NOW), NOW)).toBe(
      'Silence from 16:10 tomorrow',
    );
  });
});
