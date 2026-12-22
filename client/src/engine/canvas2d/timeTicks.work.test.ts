/**
 * How much of a window one draw converts between instants and the wall clock on a plot about one
 * label wide (#785): counted, not timed, so a busy host changes nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { timeTicks } from './timeTicks';

const work = vi.hoisted(() => ({ toInstant: 0 }));

vi.mock('@internationalized/date', async (importOriginal) => {
  const m = await importOriginal<typeof import('@internationalized/date')>();
  return {
    ...m,
    toZoned: (...a: Parameters<typeof m.toZoned>) => {
      work.toInstant += 1;
      return m.toZoned(...a);
    },
  };
});

/** Digits narrower than letters: a time fits where no day does, so the search goes on to the end. */
const measure = (s: string): number =>
  Array.from(s).reduce((w, c) => w + (/[a-z]/i.test(c) ? 8 : /[: ]/.test(c) ? 3 : 6), 0);

const DAY = 86_400_000;

describe('a plot about one label wide over many days', () => {
  it.each([
    ['six weeks', 42],
    ['a year', 365],
  ])('%s: converts each midnight once a draw', (_, days) => {
    for (let widthPx = 20; widthPx <= 40; widthPx += 1) {
      work.toInstant = 0;
      const fromMs = Date.UTC(2026, 2, 28, 11, 33);
      timeTicks({
        fromMs,
        toMs: fromMs + days * DAY,
        widthPx,
        timeZone: 'Europe/London',
        measure,
        minGapPx: 8,
      });
      // The midnights, and the few hours next to where a label may fit.
      expect(work.toInstant, `${String(widthPx)} px`).toBeLessThan(days + 100);
    }
  });
});
