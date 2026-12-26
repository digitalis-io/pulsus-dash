/**
 * unit:axis-scales (#408; T27 §10 S4, T27-006): log 2/10 exclusions and the meter text, symlog
 * values, soft limits widen only, hard limits fix the domain with the note, a #93 pin wins, the
 * log and symlog ticks, decimals, and an AxisSpec of side and label only (#69 Part 1).
 */
import { describe, expect, it } from 'vitest';
import type { AxisScale, AxisSpec } from '../engine/api';
import { formatTick, tickTexts, type Unit } from '../i18n/format';
import { axisNoteText } from '../charts/chartText';
import { axisExclusions, powScale, resolveAxis, toScale, type AxisInput } from './axes';

const AXIS: AxisSpec = {
  side: 'left',
  scale: { kind: 'linear' },
  softMin: null,
  softMax: null,
  min: null,
  max: null,
  label: '',
  decimals: null,
};
const LOG10_SCALE: AxisScale = { kind: 'log', base: 10 };
const LOG10: AxisSpec = { ...AXIS, scale: LOG10_SCALE };
const input = (spec: AxisSpec | null, o: Partial<AxisInput> = {}): AxisInput => ({
  spec,
  pin: null,
  extent: null,
  positive: null,
  height: 200,
  labelHeight: 14,
  base: 1000,
  ...o,
});
const f64 = (a: readonly number[]): Float64Array => Float64Array.from(a);

describe('scales (T27-006, S4)', () => {
  it('log10 omits 0 and −1, with "2 ≤ 0 not shown"', () => {
    expect(toScale(0, LOG10_SCALE)).toBeNaN();
    expect(toScale(-1, LOG10_SCALE)).toBeNaN();
    expect(toScale(1000, LOG10_SCALE)).toBe(3);
    expect(toScale(8, { kind: 'log', base: 2 })).toBe(3);
    const model = resolveAxis(input(LOG10, { positive: { min: 10, max: 100 } }));
    const ex = axisExclusions(
      [{ ts: f64([0, 1, 2, 3]), vs: f64([0, -1, 10, 100]) }],
      { fromMs: 0, toMs: 3 },
      model,
    );
    expect(ex).toEqual({ nonPositive: 2, outside: 0 });
    expect(axisNoteText(ex)).toBe('2 ≤ 0 not shown');
  });

  it('symlog (c = 1) of 9 is 1, of −9 is −1, of 0 is 0', () => {
    const s = { kind: 'symlog', linearThreshold: 1 } as const;
    expect(toScale(9, s)).toBe(1);
    expect(toScale(-9, s)).toBe(-1);
    expect(toScale(0, s)).toBe(0);
    expect(toScale(990, { kind: 'symlog', linearThreshold: 10 })).toBe(2);
  });

  it('b^k is exact for both bases', () => {
    expect(powScale(10, 3)).toBe(1000);
    expect(powScale(10, -2)).toBe(0.01);
    expect(powScale(2, 10)).toBe(1024);
    expect(powScale(2, -1)).toBe(0.5);
  });
});

describe('limits (T27-006, S4)', () => {
  it('softMax 100 over a max of 40: the top is at least 100; a soft limit never narrows', () => {
    const m = resolveAxis(input({ ...AXIS, softMax: 100 }, { extent: { min: 0, max: 40 } }));
    expect(m.max).toBeGreaterThanOrEqual(100);
    expect(m.fixed).toBe(false);
    const wide = resolveAxis(input({ ...AXIS, softMax: 10 }, { extent: { min: 0, max: 400 } }));
    expect(wide.max).toBeGreaterThanOrEqual(400);
  });

  it('min/max fix the domain; 3 values outside it are noted', () => {
    const m = resolveAxis(input({ ...AXIS, min: 0, max: 50 }, { extent: { min: -5, max: 70 } }));
    expect([m.min, m.max, m.lo, m.hi, m.fixed]).toEqual([0, 50, 0, 50, true]);
    expect(m.ticks.every((t) => t >= 0 && t <= 50)).toBe(true);
    const ex = axisExclusions(
      [{ ts: f64([0, 1, 2, 3, 4, 9]), vs: f64([10, 60, 70, -5, 20, 99]) }],
      { fromMs: 0, toMs: 5 },
      m,
    );
    // The sample at 9 is outside the window.
    expect(ex).toEqual({ nonPositive: 0, outside: 3 });
    expect(axisNoteText(ex)).toBe('3 values outside the fixed range');
    expect(axisNoteText({ nonPositive: 1, outside: 1 })).toBe(
      '1 ≤ 0 not shown · 1 value outside the fixed range',
    );
    expect(axisNoteText({ nonPositive: 0, outside: 0 })).toBe('');
  });

  it('one hard end: the other stays nice', () => {
    const m = resolveAxis(input({ ...AXIS, min: 5 }, { extent: { min: 7, max: 93 } }));
    expect(m.min).toBe(5);
    expect(m.max).toBe(100);
  });

  it('a #93 pin wins over every limit', () => {
    const m = resolveAxis(
      input(
        { ...AXIS, min: 0, max: 50, softMax: 500 },
        { pin: { min: 5, max: 7 }, extent: { min: 0, max: 40 } },
      ),
    );
    expect([m.min, m.max, m.fixed]).toEqual([5, 7, true]);
    const log = resolveAxis(input({ ...LOG10, min: 1 }, { pin: { min: 10, max: 1000 } }));
    expect([log.min, log.max, log.lo, log.hi]).toEqual([10, 1000, 1, 3]);
    // A pin a log axis cannot show (≤ 0) is ignored.
    const bad = resolveAxis(
      input(LOG10, { pin: { min: -5, max: 10 }, positive: { min: 1, max: 100 } }),
    );
    expect([bad.min, bad.max]).toEqual([1, 100]);
  });
});

describe('ticks (T27-006)', () => {
  it('log10: whole decades around the positive data, every one when they fit', () => {
    const m = resolveAxis(input(LOG10, { positive: { min: 3, max: 42_000 } }));
    expect([m.min, m.max, m.lo, m.hi]).toEqual([1, 100_000, 0, 5]);
    expect(m.ticks).toEqual([1, 10, 100, 1000, 10_000, 100_000]);
    expect(m.at).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('log10: every m-th decade on a short plot', () => {
    // 7.5 px a decade: every third (22.5 px) clears a label line and 2 px.
    const m = resolveAxis(input(LOG10, { positive: { min: 1, max: 1e8 }, height: 60 }));
    expect(m.ticks).toEqual([1, 1e3, 1e6]);
  });

  it('log2 over 1 to 1024; nothing positive draws [1, 2]', () => {
    const m = resolveAxis(
      input({ ...AXIS, scale: { kind: 'log', base: 2 } }, { positive: { min: 1, max: 1000 } }),
    );
    expect([m.min, m.max]).toEqual([1, 1024]);
    expect(m.ticks[0]).toBe(1);
    expect(m.ticks.at(-1)).toBe(1024);
    const none = resolveAxis(input({ ...AXIS, scale: { kind: 'log', base: 2 } }));
    expect([none.min, none.max]).toEqual([1, 2]);
  });

  it('symlog: 0 and ±c·10^k outward from 0 while they clear a label, the domain out to them', () => {
    const m = resolveAxis(
      input(
        { ...AXIS, scale: { kind: 'symlog', linearThreshold: 1 } },
        { extent: { min: -50, max: 500 } },
      ),
    );
    expect([m.min, m.max]).toEqual([-100, 1000]);
    // ±1 sit 12 px from 0 on this 200 px plot: too close, so they are skipped.
    expect(m.ticks).toEqual([-100, -10, 0, 10, 100, 1000]);
    expect(m.at[2]).toBe(0);
  });
});

describe('decimals and plain specs', () => {
  it('decimals fix the tick labels’ fraction digits after the unit scaling', () => {
    expect(formatTick(1.5, { kind: 'none' }, 2)).toBe('1.50');
    expect(formatTick(1234, { kind: 'none' }, 1)).toBe('1.2k');
    expect(formatTick(2.5, { kind: 'none' }, 0)).toBe('3');
    expect(formatTick(0.125, { kind: 'percent' }, 2)).toBe('0.13 %');
    expect(formatTick(1234, { kind: 'none' }, null)).toBe('1.23k');
  });

  it('an AxisSpec of side and label only is a linear auto axis (#69 Part 1)', () => {
    const plain = resolveAxis(input({ side: 'left' }, { extent: { min: 0, max: 100 } }));
    const full = resolveAxis(input(AXIS, { extent: { min: 0, max: 100 } }));
    expect(plain).toEqual(full);
  });
});

describe('fixed decimals (#866)', () => {
  const CORES: Unit = { kind: 'suffix', suffix: 'cores' };
  const UNITS: readonly Unit[] = [CORES, { kind: 'none' }, { kind: 'percentunit' }];

  it('no two ticks of an axis have the same label, at any height, with 0 to 3 decimals', () => {
    const extents = [
      { min: 0, max: 0.4 },
      { min: -0.03, max: 0.02 },
      { min: 0, max: 1.3 },
      { min: 0, max: 2400 },
    ];
    const repeated: string[] = [];
    for (const extent of extents) {
      for (const unit of UNITS) {
        for (const decimals of [0, 1, 2, 3]) {
          for (let height = 40; height <= 1000; height += 40) {
            const m = resolveAxis(input({ ...AXIS, decimals }, { extent, height }));
            const texts = tickTexts(m.ticks, unit, decimals);
            // `-0.0` reads as `0.0`.
            const read = texts.map((x) => (/^-[0.]*(?![0-9.])/.test(x) ? x.slice(1) : x));
            if (new Set(read).size !== read.length) {
              repeated.push(`${String(extent.max)} ${String(decimals)} ${String(height)}`);
            }
          }
        }
      }
    }
    expect(repeated).toEqual([]);
  });

  it('takes as few more decimals as tell the ticks apart, the same on every tick', () => {
    expect(tickTexts([0, 0.05, 0.1, 0.15, 0.2], CORES, 1)).toEqual([
      '0.00 cores',
      '0.05 cores',
      '0.10 cores',
      '0.15 cores',
      '0.20 cores',
    ]);
    expect(tickTexts([-0.04, 0], CORES, 1)).toEqual(['-0.04 cores', '0.00 cores']);
  });

  it('past ten decimals the ticks have the unit’s own digits', () => {
    expect(tickTexts([1e-12, 1e-11, 1e-10], CORES, 2)).toEqual([
      '1e-12 cores',
      '1e-11 cores',
      '1e-10 cores',
    ]);
  });

  it('keeps the chosen decimals when they tell the ticks apart, and with nothing to tell', () => {
    expect(tickTexts([0, 0.2, 0.4], CORES, 1)).toEqual(['0.0 cores', '0.2 cores', '0.4 cores']);
    expect(tickTexts([0, 20], CORES, 0)).toEqual(['0 cores', '20 cores']);
    expect(tickTexts([1, 1], CORES, 1)).toEqual(['1.0 cores', '1.0 cores']);
    expect(tickTexts([0, 0.05], CORES, null)).toEqual(['0 cores', '0.05 cores']);
  });
});
