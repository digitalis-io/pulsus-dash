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
} from './step';

interface StepCase {
  from: number;
  to: number;
  width_px: number;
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
    check(logCasesRaw, 14, logGrid);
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
