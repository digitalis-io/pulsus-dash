import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, PanelQueryRef, VarValue } from '../api/types';
import { chartGrid, logGrid } from '../data/step';
import { settingTexts, stepLimits } from './minStep';
import { intervalMs, isInterval } from './stepInterval';

const H = 3_600_000;
const at: Pick<DataPanelSpec, 'id' | 'title' | 'grid' | 'vis'> = {
  id: 'p-1',
  title: 'P',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  vis: { kind: 'line' },
};
const one = (dataInterval?: string, minStep?: string): DataPanelSpec => ({
  ...at,
  query: { lang: 'promql', text: 'up', ...(dataInterval === undefined ? {} : { dataInterval }) },
  ...(minStep === undefined ? {} : { minStep }),
});
const several = (queries: PanelQueryRef[], minStep?: string): DataPanelSpec => ({
  ...at,
  queries,
  ...(minStep === undefined ? {} : { minStep }),
});
const NONE: ReadonlyMap<string, VarValue> = new Map();
/** The step of `p` over `span` at 600 px. */
const step = (p: DataPanelSpec, span = H, vars = NONE) =>
  chartGrid(0, span, 600, false, stepLimits(p, vars).minMs)?.stepMs;

describe('unit:min-step: the step (ADR-0092)', () => {
  it('a duration from 15 s to 1 d, or one variable', () => {
    expect(['15s', '90s', '1m', '24h', '1d'].map(intervalMs)).toEqual([
      15_000, 90_000, 60_000, 86_400_000, 86_400_000,
    ]);
    for (const s of ['', '10s', '2d', '1m30', '1m30s', '60', '$res'])
      expect(intervalMs(s)).toBeNull();
    for (const s of ['1m', '$res', '${res}']) expect(isInterval(s)).toBe(true);
    for (const s of ['$a$b', '$', '$__interval', '${a', '10s', ''])
      expect(isInterval(s)).toBe(false);
  });

  it("the least step of the ladder at or over the width's and every setting", () => {
    expect(step(one())).toBe(15_000);
    expect(step(one('1m'))).toBe(60_000);
    expect(step(one('45s'))).toBe(60_000);
    expect(step(one('1m', '5m'))).toBe(300_000);
    expect(step(one('1h', '5m'))).toBe(H);
    // 7 days: the width's own step is longer.
    expect(step(one('1m'), 168 * H)).toBe(step(one(), 168 * H));
    // One step per panel, whichever query asks for it.
    const two = several([
      { ref: 'A', lang: 'promql', text: 'a', dataInterval: '1m' },
      { ref: 'B', lang: 'promql', text: 'b' },
    ]);
    expect(step(two)).toBe(60_000);
    expect(stepLimits(two, NONE).scrapeMs).toEqual({ A: 60_000 });
    // Bars and logs, each on its own ladder.
    expect(chartGrid(0, H, 600, true, 300_000)?.stepMs).toBe(300_000);
    expect(logGrid(0, H, 600, 60_000)?.stepMs).toBe(60_000);
  });

  it('a data interval sets the rate window, a minimum step does not; 15 s is what it is without', () => {
    expect(stepLimits(one('1m', '5m'), NONE)).toEqual({
      minMs: 300_000,
      scrapeMs: { A: 60_000 },
      bad: [],
    });
    expect(stepLimits(one(undefined, '5m'), NONE).scrapeMs).toEqual({});
    expect(stepLimits(one('15s'), NONE)).toEqual({ minMs: 15_000, scrapeMs: {}, bad: [] });
    expect(stepLimits(one(), NONE)).toEqual({ minMs: 0, scrapeMs: {}, bad: [] });
  });

  it('an expression has the largest interval of its inputs, by the text that runs', () => {
    const p = several([
      { ref: 'A', lang: 'promql', text: 'a', dataInterval: '1m' },
      { ref: 'B', lang: 'promql', text: 'b', dataInterval: '5m' },
      { ref: 'C', lang: 'expression', text: 'A * 2' },
      { ref: 'D', lang: 'expression', text: 'A / B' },
    ]);
    expect(stepLimits(p, NONE).scrapeMs).toEqual({ A: 60_000, B: 300_000, C: 60_000, D: 300_000 });
    expect(stepLimits(p, NONE, { C: 'B * 2' }).scrapeMs.C).toBe(300_000);
    expect(stepLimits(p, NONE, { C: '2' }).scrapeMs.C).toBeUndefined();
  });

  it('a variable: its one value, else no minimum and its name', () => {
    const p = one('$res');
    const of = (v: VarValue) => stepLimits(p, new Map([['res', v]]));
    expect(of({ values: ['5m'] })).toEqual({ minMs: 300_000, scrapeMs: { A: 300_000 }, bad: [] });
    expect(of('5m').minMs).toBe(300_000);
    for (const v of ['auto', '10s', '2d', { all: '.*' }, { values: ['1m', '5m'] }] as VarValue[])
      expect(of(v)).toEqual({ minMs: 0, scrapeMs: {}, bad: ['res'] });
    // Not ready: the run is blocked, and nothing is said of its value.
    expect(stepLimits(p, NONE)).toEqual({ minMs: 0, scrapeMs: {}, bad: [] });
    // Named once, however often it is used.
    expect(stepLimits(one('$res', '${res}'), new Map([['res', 'auto']])).bad).toEqual(['res']);
    expect(settingTexts(one('$res', '1m'))).toEqual(['1m', '$res']);
    expect(settingTexts(one())).toEqual([]);
  });
});
