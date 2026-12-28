import { describe, expect, it } from 'vitest';
import logCasesRaw from '../../../wire/fixtures/json/log-step.json?raw';
import atCasesRaw from '../../../wire/fixtures/json/promql-step-at.json?raw';
import casesRaw from '../../../wire/fixtures/json/promql-step.json?raw';
import {
  LOG_LADDER_MS,
  MAX_STEPS,
  PROM_LADDER_MS,
  PROM_POINTS_PER_PX,
  logGrid,
  promGrid,
  promGridAt,
  sampleWidthPx,
  type Grid,
  barSteps,
  chartGrid,
  ladderUp,
} from './step';

interface StepCase {
  from: number;
  to: number;
  width_px: number;
  /** The least step (the log routes' `min_step_ms`, #888). */
  min_step_ms?: number;
  step?: number;
  start?: number;
  end?: number;
  error?: string;
}

function check(raw: string, n: number, grid: (f: number, t: number, w: number) => Grid | null) {
  const cases = JSON.parse(raw) as StepCase[];
  expect(cases).toHaveLength(n);
  for (const c of cases) {
    const g = grid(c.from, c.to, c.width_px);
    if (c.error === 'range') {
      expect(g, `${String(c.from)}..${String(c.to)}`).toBeNull();
    } else {
      expect(g, `${String(c.from)}..${String(c.to)} @${String(c.width_px)}`).toEqual({
        startMs: c.start,
        endMs: c.end,
        stepMs: c.step,
      });
    }
  }
}

describe('unit:promql-step (TS half)', () => {
  it('has the Go ladders', () => {
    expect(PROM_LADDER_MS).toEqual([
      15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 720e3, 900e3, 1800e3, 3600e3, 7200e3, 10800e3, 21600e3,
      43200e3, 86400e3,
    ]);
    expect(LOG_LADDER_MS).toEqual([
      1e3, 5e3, 10e3, 15e3, 30e3, 60e3, 300e3, 900e3, 3600e3, 21600e3, 86400e3,
    ]);
  });

  it('matches every case of promql-step.json', () => {
    check(casesRaw, 21, promGrid);
  });

  it('matches every case of log-step.json (unit:log-step)', () => {
    const cases = JSON.parse(logCasesRaw) as StepCase[];
    expect(cases).toHaveLength(21);
    const plain = cases.filter((c) => c.min_step_ms === undefined);
    check(JSON.stringify(plain), 14, logGrid);
    for (const c of cases) {
      const g = logGrid(c.from, c.to, c.width_px, c.min_step_ms);
      const name = `${String(c.from)}..${String(c.to)} min ${String(c.min_step_ms)}`;
      if (c.error !== undefined) expect(g, name).toBeNull();
      else expect(g, name).toEqual({ startMs: c.start, endMs: c.end, stepMs: c.step });
    }
  });
});

describe('promGridAt parity (#304 §A.1)', () => {
  it('matches every case of promql-step-at.json', () => {
    const cases = JSON.parse(atCasesRaw) as (StepCase & { step_ms: number })[];
    expect(cases).toHaveLength(10);
    for (const c of cases) {
      const g = promGridAt(c.from, c.to, c.step_ms);
      const name = `${String(c.from)}..${String(c.to)} @${String(c.step_ms)}`;
      if (c.error !== undefined) expect(g, name).toBeNull();
      else expect(g, name).toEqual({ startMs: c.start, endMs: c.end, stepMs: c.step_ms });
    }
  });
});

describe('two PromQL points per CSS px', () => {
  const H = 3_600_000;
  it('6 h at 400 px is 30 s', () => {
    expect(PROM_POINTS_PER_PX).toBe(2);
    expect(sampleWidthPx(400)).toBe(800);
    expect(promGrid(0, 6 * H, sampleWidthPx(400))?.stepMs).toBe(30_000);
    // One point per px would be 60 s: the bursts shorter than a minute average away.
    expect(promGrid(0, 6 * H, 400)?.stepMs).toBe(60_000);
  });

  it('the 11 000-step cap still holds on a wide chart', () => {
    for (const span of [H, 24 * H, 7 * 24 * H, 30 * 24 * H, 365 * 24 * H]) {
      const g = promGrid(0, span, sampleWidthPx(10_000));
      expect(g).not.toBeNull();
      if (g !== null) expect((g.endMs - g.startMs) / g.stepMs).toBeLessThanOrEqual(MAX_STEPS);
    }
  });
});

describe('bars over time: at most one step per 4 px of the plot (#849)', () => {
  const H = 3_600_000;
  it.each([
    // [hours, chart px, a line's step, the bars' step], in s.
    [1, 300, 15, 120],
    [1, 500, 15, 60],
    [1, 1200, 15, 15],
    [24, 300, 120, 1800],
    [24, 500, 60, 900],
    [24, 1200, 30, 600],
    [168, 300, 900, 21600],
    [168, 500, 600, 7200],
    [168, 1200, 300, 3600],
  ])('%i h on %i px', (hours, widthPx, line, bars) => {
    const to = 1_000 * 168 * H;
    const at = (b: boolean) => chartGrid(to - hours * H, to, widthPx, b);
    expect(at(false)?.stepMs).toBe(line * 1000);
    expect(at(true)?.stepMs).toBe(bars * 1000);
    expect((hours * H) / (at(true)?.stepMs ?? 0)).toBeLessThanOrEqual((widthPx - 100) / 4);
  });

  it('never asks for more steps than a line, and has a step however narrow the chart', () => {
    for (let widthPx = 1; widthPx < 2_000; widthPx += 37) {
      for (const span of [60_000, H, 5 * H, 24 * H, 700 * H, 9_000 * H]) {
        const line = chartGrid(0, span, widthPx, false)?.stepMs ?? 0;
        expect(chartGrid(0, span, widthPx, true)?.stepMs).toBeGreaterThanOrEqual(line);
      }
    }
    expect([barSteps(10), barSteps(300), barSteps(1200)]).toEqual([1, 50, 275]);
  });
});

describe('a minimum step (ADR-0092)', () => {
  const H = 3_600_000;
  it('raises the step to the next of the ladder, and 0 changes nothing', () => {
    for (const span of [H, 6 * H, 24 * H, 168 * H, 5_000 * H]) {
      for (const w of [120, 400, 600, 1900]) {
        for (const bars of [false, true]) {
          const plain = chartGrid(0, span, w, bars);
          expect(chartGrid(0, span, w, bars, 0)).toEqual(plain);
          for (const min of [15e3, 45e3, 60e3, 300e3, 86400e3]) {
            const s = chartGrid(0, span, w, bars, min)?.stepMs ?? 0;
            const want = PROM_LADDER_MS.find((x) => x >= min && x >= (plain?.stepMs ?? 0));
            expect(s).toBe(want);
          }
        }
      }
    }
  });

  it('ladderUp: the least step at or over a time, else none', () => {
    expect(ladderUp(45_000, PROM_LADDER_MS)).toBe(60_000);
    expect(ladderUp(45_000, LOG_LADDER_MS)).toBe(60_000);
    expect(ladderUp(120_000, LOG_LADDER_MS)).toBe(300_000);
    expect(ladderUp(86_400_001, PROM_LADDER_MS)).toBeUndefined();
  });
});
