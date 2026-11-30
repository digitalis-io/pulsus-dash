/**
 * The wall clock (T24 §5.3, T24-011, T24-012; #199): `unit:countdown-due` (the text, its due time
 * and the next text, the announced crossings, and the 137 ms property) and `unit:wall-clock` (one
 * timer at the earliest due, none while hidden, every subscriber on resume, the last unsubscribe).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { countdownAnnounce, countdownCore, countdownText } from '../widgets/clock/format';
import { boundaryDue, countdownDue, createWallClock } from './wallClock';

const TO = Date.UTC(2026, 10, 26, 12, 34, 56);
const TOKYO = 'Asia/Tokyo';

describe('unit:countdown-due', () => {
  const due = countdownDue(TO);
  const at = (r: number): number => TO - r;
  const core = (r: number): string => countdownCore(r);

  it.each([
    // T24-012: the text first reads 1 min here too, so this step is announced as well.
    [125_000, '2 min', 5_001, '1 min', true],
    [120_000, '2 min', 1, '1 min', true],
    [960_000, '16 min', 1, '15 min', true],
    [60_000, '1 min', 1, '59 s', false],
    [1_000, '1 s', 1, 'now', false],
  ])('r %i reads %s, changes %i ms later to %s', (r, text, step, next, announced) => {
    expect(core(r)).toBe(text);
    expect(due(at(r)) - at(r)).toBe(step);
    expect(core(r - step)).toBe(next);
    expect(countdownAnnounce(r, r - step) !== null).toBe(announced);
  });

  it('r 1 ms: due at `to`, then `since … (0 s)`, announced', () => {
    expect(due(at(1)) - at(1)).toBe(1);
    const text = countdownText(TO, at(0), TOKYO, 'en-GB', 'auto');
    expect(text).toBe('since 21:34 (0 s)');
    expect(countdownAnnounce(1, 0)).toBe('crossing');
  });

  it('after `to`: e 59 999 changes 1 ms later to 1 min', () => {
    const now = TO + 59_999;
    expect(due(now) - now).toBe(1);
    expect(countdownText(TO, now + 1, TOKYO, 'en-GB', 'auto')).toBe('since 21:34 (1 min)');
  });

  it('property: from 200 s to −130 s in 137 ms steps, the text changes exactly at due', () => {
    const text = (now: number): string => countdownText(TO, now, TOKYO, 'en-GB', 'auto');
    for (let now = TO - 200_000; now <= TO + 130_000; now += 137) {
      const d = due(now);
      expect(d).toBeGreaterThan(now);
      expect(text(d - 1), `${String(now)}: unchanged before due`).toBe(text(now));
      expect(text(d), `${String(now)}: changed at due`).not.toBe(text(now));
    }
  });

  it('boundaryDue is the next whole unit', () => {
    expect(boundaryDue(60_000)(125_000)).toBe(180_000);
    expect(boundaryDue(60_000)(120_000)).toBe(180_000);
    expect(boundaryDue(1_000)(999)).toBe(1_000);
  });
});

describe('unit:wall-clock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(TO - 120_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function doc() {
    const listeners: (() => void)[] = [];
    const d = {
      hidden: false,
      addEventListener: (_: string, fn: () => void) => {
        listeners.push(fn);
      },
    };
    const set = (hidden: boolean): void => {
      d.hidden = hidden;
      for (const fn of listeners) fn();
    };
    return { d, set };
  }

  it('one timer at the earliest due; none while hidden; all on resume; cleared at the end', () => {
    const { d, set } = doc();
    const clock = createWallClock(Date.now, undefined, d as unknown as Document);
    const zone = vi.fn();
    const count = vi.fn();
    const offZone = clock.subscribe(zone, boundaryDue(60_000));
    const offCount = clock.subscribe(count, countdownDue(TO));
    expect(vi.getTimerCount()).toBe(1);
    // The countdown's next change (1 ms on, at `1 min`) comes first.
    vi.advanceTimersByTime(1);
    expect(count).toHaveBeenCalledTimes(1);
    expect(zone).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    // Hidden at r = 90 s: no timer.
    vi.setSystemTime(TO - 90_000);
    set(true);
    expect(vi.getTimerCount()).toBe(0);
    // Visible at r = 30 s: every subscriber at once, then one timer again.
    vi.setSystemTime(TO - 30_000);
    const before = { zone: zone.mock.calls.length, count: count.mock.calls.length };
    set(false);
    expect(zone.mock.calls.length).toBe(before.zone + 1);
    expect(count.mock.calls.length).toBe(before.count + 1);
    expect(vi.getTimerCount()).toBe(1);
    // The resume announces the crossing of 1 min once, with the text now.
    expect(countdownAnnounce(90_000, 30_000)).toBe('crossing');
    expect(countdownText(TO, TO - 30_000, TOKYO, 'en-GB', 'auto')).toBe('in 30 s');
    offZone();
    offCount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
