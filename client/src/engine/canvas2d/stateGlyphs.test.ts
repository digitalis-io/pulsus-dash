// `unit:state-glyph-fit` (T21-003 as amended, owner decision 2026-11-30): a state timeline glyph
// only where it fits comfortably; merged narrow spans of one state get one centred glyph; under the
// patterns preference narrow alert runs without a glyph get a top-edge tick.
import { describe, expect, it } from 'vitest';
import type { HealthState } from '../api';
import type { Mark, Run } from '../../vis/transforms/stateRuns';
import { GLYPH_FIT, GLYPH_FIT_H, GLYPH_PX, glyphPlan, runFits } from './stateGlyphs';

/** A run over [from, to) CSS px (1 ms = 1 px below). */
const run = (from: number, to: number, state: HealthState | null, pattern = 'solid'): Run =>
  ({ fromMs: from, toMs: to, state, pattern }) as unknown as Run;
const asRun = (r: Run): Mark => ({ kind: 'run', run: r });
const reduction = (runs: Run[]): Mark =>
  ({ kind: 'reduction', runs, alerts: [] }) as unknown as Mark;
const id = (ms: number): number => ms;
const H = 20;

describe('unit:state-glyph-fit', () => {
  it('the fit is the glyph plus 4 px each side, about 18 px', () => {
    expect(GLYPH_FIT).toBe(GLYPH_PX + 8);
    expect(GLYPH_FIT).toBeGreaterThanOrEqual(18);
    expect(runFits(GLYPH_FIT, GLYPH_FIT_H)).toBe(true);
    expect(runFits(GLYPH_FIT - 1, H)).toBe(false);
    expect(runFits(100, GLYPH_FIT_H - 1)).toBe(false);
  });

  it('a wide range: many narrow runs of changing state draw no glyph and no tick', () => {
    const marks: Mark[] = [];
    for (let k = 0; k < 40; k++) marks.push(asRun(run(k * 8, k * 8 + 8, k % 2 ? 'failing' : 'ok')));
    const p = glyphPlan(marks, id, 0, 320, H, false);
    expect(p.centred).toEqual([]);
    expect(p.ticks).toEqual([]);
  });

  it('adjacent narrow runs of one state that fit together get one centred glyph', () => {
    const marks = [run(0, 8, 'failing'), run(8, 16, 'failing'), run(16, 24, 'failing')].map(asRun);
    const p = glyphPlan(marks, id, 0, 100, H, false);
    expect(p.centred).toEqual([{ x: 12, state: 'failing' }]);
  });

  it('a merged span that does not fit gets no glyph; a reduction never carries one and ends a span', () => {
    const narrow = [run(0, 8, 'watch'), run(8, 16, 'watch')].map(asRun);
    expect(glyphPlan(narrow, id, 0, 100, H, false).centred).toEqual([]);
    const same = [
      run(0, 5, 'watch'),
      run(5, 10, 'watch'),
      run(10, 15, 'watch'),
      run(15, 20, 'watch'),
    ];
    expect(glyphPlan([reduction(same)], id, 0, 100, H, false).centred).toEqual([]);
    const split = [
      asRun(run(0, 10, 'watch')),
      reduction([run(10, 12, 'watch')]),
      asRun(run(12, 22, 'watch')),
    ];
    expect(glyphPlan(split, id, 0, 100, H, false).centred).toEqual([]);
  });

  it('wide runs draw their own glyph (not in the plan); categories never get one', () => {
    const marks = [run(0, 50, 'ok'), run(50, 100, null, 'backDiagonal')].map(asRun);
    expect(glyphPlan(marks, id, 0, 100, H, true)).toEqual({ centred: [], ticks: [] });
  });

  it('a bar too low for a glyph draws none, even on a merged span', () => {
    const marks = [run(0, 15, 'failing'), run(15, 30, 'failing')].map(asRun);
    expect(glyphPlan(marks, id, 0, 100, GLYPH_FIT_H - 1, false).centred).toEqual([]);
  });

  it('glyphs never touch: centred glyphs keep at least the glyph and its padding apart', () => {
    const marks: Mark[] = [];
    for (let k = 0; k < 12; k++) {
      const s = k % 4 < 2 ? 'failing' : 'degraded';
      marks.push(asRun(run(k * 10, k * 10 + 10, s)));
    }
    const xs = glyphPlan(marks, id, 0, 120, H, false).centred.map((g) => g.x);
    expect(xs.length).toBeGreaterThan(1);
    for (let k = 1; k < xs.length; k++)
      expect((xs[k] ?? 0) - (xs[k - 1] ?? 0)).toBeGreaterThanOrEqual(GLYPH_FIT);
  });

  it('patterns on: narrow alert runs without a glyph get one top-edge tick per device px', () => {
    const marks = [
      asRun(run(0, 8, 'failing')),
      asRun(run(8, 16, 'ok')),
      reduction([run(16, 18, 'watch'), run(18, 18.4, 'degraded'), run(18.4, 20, 'ok')]),
    ];
    const p = glyphPlan(marks, id, 0, 100, H, true);
    expect(p.centred).toEqual([]);
    // A reduction's own are drawn with its alert runs (`stateTimeline.ts`, #857).
    expect(p.ticks.map((t) => t.state)).toEqual(['failing']);
    expect(glyphPlan(marks, id, 0, 100, H, false).ticks).toEqual([]);
  });
});
