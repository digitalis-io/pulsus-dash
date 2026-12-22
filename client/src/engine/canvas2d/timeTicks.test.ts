import { fromAbsolute, toCalendarDateTime } from '@internationalized/date';
import { describe, expect, it } from 'vitest';
import { mulberry32 } from '../../test/random';
import { firstStep, STEPS, ticksFor, timeTicks, type Args, type TimeTick } from './timeTicks';

const ZONES = ['Europe/London', 'UTC', 'America/New_York', 'Asia/Kolkata', 'Australia/Lord_Howe'];
const measure = (s: string): number => 7 * s.length;
const GAP = 8;
const YEAR_FROM = Date.UTC(2026, 0, 1);
const YEAR_TO = Date.UTC(2027, 0, 1);

function wallClock(ms: number, tz: string): number {
  // Local wall-clock time as a sortable number (calendar fields, not the instant).
  const c = toCalendarDateTime(fromAbsolute(ms, tz));
  return Date.UTC(c.year, c.month - 1, c.day, c.hour, c.minute, c.second, c.millisecond);
}

function checkProperties(ticks: TimeTick[], width: number, tz: string, what: string): void {
  expect(ticks.length, what).toBeGreaterThanOrEqual(1);
  for (let i = 0; i < ticks.length; i++) {
    const t = ticks[i];
    if (t === undefined) continue;
    const w = measure(t.label);
    expect(t.x - w / 2, `${what} box left ${t.label}`).toBeGreaterThanOrEqual(0);
    expect(t.x + w / 2, `${what} box right ${t.label}`).toBeLessThanOrEqual(width);
    const p = ticks[i - 1];
    if (p === undefined) continue;
    expect(t.ms, what).toBeGreaterThan(p.ms);
    expect(t.x, what).toBeGreaterThan(p.x);
    const gap = t.x - w / 2 - (p.x + measure(p.label) / 2);
    expect(gap, `${what} gap ${p.label}→${t.label}`).toBeGreaterThanOrEqual(GAP);
    expect(t.label, what).not.toBe(p.label);
    expect(wallClock(t.ms, tz), `${what} wall clock`).toBeGreaterThan(wallClock(p.ms, tz));
  }
}

describe('unit:ticks-prop time', () => {
  it('holds for 400 random windows, widths and zones', () => {
    const r = mulberry32(58);
    for (let i = 0; i < 400; i++) {
      const width = 200 + r() * 3_800;
      const range = Math.exp(
        Math.log(60_000) + r() * (Math.log(30 * 86_400_000) - Math.log(60_000)),
      );
      const tz = ZONES[Math.floor(r() * ZONES.length)] ?? 'UTC';
      const fromMs = Math.floor(YEAR_FROM + r() * (YEAR_TO - YEAR_FROM));
      const toMs = Math.floor(fromMs + range);
      const ticks = timeTicks({
        fromMs,
        toMs,
        widthPx: width,
        timeZone: tz,
        measure,
        minGapPx: GAP,
      });
      checkProperties(
        ticks,
        width,
        tz,
        `case ${String(i)} ${tz} ${new Date(fromMs).toISOString()} +${String(range)} @${String(width)}`,
      );
    }
  });

  it('holds for 40 windows over the London DST changes', () => {
    const r = mulberry32(158);
    const days = [Date.UTC(2026, 2, 29, 1), Date.UTC(2026, 9, 25, 1)];
    for (let i = 0; i < 40; i++) {
      const change = days[i % 2] ?? 0;
      const width = 200 + r() * 3_800;
      const range = Math.exp(
        Math.log(3_600_000) + r() * (Math.log(3 * 86_400_000) - Math.log(3_600_000)),
      );
      const fromMs = Math.floor(change - r() * range);
      const toMs = Math.ceil(Math.max(fromMs + range, change + 60_000));
      const ticks = timeTicks({
        fromMs,
        toMs,
        widthPx: width,
        timeZone: 'Europe/London',
        measure,
        minGapPx: GAP,
      });
      checkProperties(ticks, width, 'Europe/London', `dst case ${String(i)}`);
    }
  });
});

describe('unit:ticks-prop DST examples', () => {
  const labels = (fromIso: string, toIso: string): string[] =>
    timeTicks({
      fromMs: Date.parse(fromIso),
      toMs: Date.parse(toIso),
      widthPx: 1_000,
      timeZone: 'Europe/London',
      measure,
      minGapPx: GAP,
    }).map((t) => t.label);

  it('fall back: the repeated hour is not labelled twice', () => {
    expect(labels('2026-10-24T23:00:00Z', '2026-10-25T06:00:00Z')).toEqual([
      '00:30',
      '01:00',
      '01:30',
      '02:00',
      '02:30',
      '03:00',
      '03:30',
      '04:00',
      '04:30',
      '05:00',
      '05:30',
    ]);
  });

  it('spring forward: the missing hour is skipped', () => {
    expect(labels('2026-03-29T00:00:00Z', '2026-03-29T06:00:00Z')).toEqual([
      '00:30',
      '02:00',
      '02:30',
      '03:00',
      '03:30',
      '04:00',
      '04:30',
      '05:00',
      '05:30',
      '06:00',
      '06:30',
    ]);
  });
});

// #774: no label fits a plot this narrow, and the search must not try every smaller step's
// thousands of instants on each frame. Work is counted, not timed: `measure` runs once per instant.
describe('a plot narrower than every label', () => {
  it.each([
    ['one hour', 3_600_000],
    ['24 hours', 86_400_000],
    ['one year', YEAR_TO - YEAR_FROM],
  ])('%s: gives up after a few hundred instants', (_, range) => {
    let measured = 0;
    const ticks = timeTicks({
      fromMs: YEAR_FROM,
      toMs: YEAR_FROM + range,
      widthPx: 24,
      timeZone: 'Europe/London',
      measure: (t) => {
        measured += 1;
        return measure(t);
      },
      minGapPx: GAP,
    });
    expect(ticks).toEqual([]);
    expect(measured).toBeLessThan(500);
  });
});

// #774 review r1: the early end takes no label from a plot that had one. The search without it is the
// old code: every smaller step, in turn.
describe('a plot about as wide as its labels', () => {
  /** Text widths in the shape of a proportional font: `1` and `:` narrow, letters wide. */
  const proportional = (s: string): number =>
    Array.from(s).reduce(
      (w, c) => w + (c === '1' ? 5 : /[: ]/.test(c) ? 3 : /[a-z]/i.test(c) ? 8 : 7),
      0,
    );
  /** Every smaller step in turn, to the end. */
  const fullSearch = (a: Args): TimeTick[] => {
    for (const s of STEPS.slice(0, firstStep(a) + 1).reverse()) {
      const ticks = ticksFor(s, a);
      if (ticks.length > 0) return ticks;
    }
    return [];
  };
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const RANGES = [5 * MIN, HOUR, 6 * HOUR, DAY, 7 * DAY, 30 * DAY, 180 * DAY, 365 * DAY];
  const args = (range: number, widthPx: number, timeZone: string, width: typeof measure): Args => ({
    fromMs: Date.UTC(2026, 2, 28, 11, 33),
    toMs: Date.UTC(2026, 2, 28, 11, 33) + range,
    widthPx,
    timeZone,
    measure: width,
    minGapPx: GAP,
  });

  it.each([
    ['fixed', measure, 35],
    ['proportional', proportional, 23],
  ])('keeps every label the full search finds (%s widths)', (_, width, narrowest) => {
    let labelled = 0;
    // UTC converts without the zone's rules, which makes the full search quick enough to compare.
    for (const range of RANGES)
      for (let w = narrowest - 1; w <= narrowest + 17; w += 2) {
        const a = args(range, w, 'UTC', width);
        const full = fullSearch(a);
        if (full.length > 0) labelled += 1;
        expect(timeTicks(a), `${String(range / HOUR)} h at ${String(w)} px`).toEqual(full);
      }
    expect(labelled).toBeGreaterThan(20);
    // Across a clock change.
    for (const w of [narrowest, narrowest + 4]) {
      const a = args(DAY, w, 'Europe/London', width);
      expect(timeTicks(a)).toEqual(fullSearch(a));
    }
  });

  // #785: a day's midnight gives its other instants, but not on the day of a clock change: at
  // midnight itself (Cairo, Santiago), by half an hour (Lord Howe), late in the day (Nuuk).
  it.each([
    ['Africa/Cairo', '2026-04-23T22:00Z', '2026-10-29T21:00Z'],
    ['America/Santiago', '2026-04-05T03:00Z', '2026-09-06T04:00Z'],
    ['Australia/Lord_Howe', '2026-04-04T15:00Z', '2026-10-03T15:30Z'],
    // A 45 minute offset, and a day that was skipped (30 December 2011).
    ['Pacific/Chatham', '2026-04-04T14:00Z', '2026-09-26T14:00Z'],
    ['Pacific/Apia', '2011-12-30T10:00Z'],
    ['America/Nuuk', '2026-03-29T01:00Z', '2026-10-25T01:00Z'],
  ])('keeps them across the clock changes of %s', (timeZone, ...changes) => {
    let labelled = 0;
    for (const change of changes)
      for (const range of [3 * HOUR, DAY])
        for (const widthPx of [27, 36, 48]) {
          const fromMs = Date.parse(change) - Math.round(range / 2);
          const a = { ...args(range, widthPx, timeZone, proportional), fromMs };
          a.toMs = fromMs + range;
          const full = fullSearch(a);
          if (full.length > 0) labelled += 1;
          expect(timeTicks(a), `${change} ${String(range / HOUR)} h ${String(widthPx)} px`).toEqual(
            full,
          );
        }
    expect(labelled).toBeGreaterThan(3);
  });

  it('measures each minute of the day at most once a step, not every instant', () => {
    let measured = 0;
    timeTicks({
      ...args(365 * DAY, 24, 'Europe/London', proportional),
      measure: (t) => {
        measured += 1;
        return proportional(t);
      },
    });
    expect(measured).toBeLessThan(3_000);
  });
});
