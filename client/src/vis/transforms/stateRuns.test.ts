/**
 * unit:state-runs (T21 §10, I-A): coverage, runs, categories, reduction marks, hit-test and the
 * disclosure line. Defaults: w = [0, 6 000) ms, step 1 000 ms. A run is written (text, [from, to)).
 */
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../../data/frames';
import type { HealthState, TimeWindow, ValueMapping } from '../../engine/api';
import { CATEGORY_PATTERNS } from '../../engine/patterns';
import {
  coverage,
  hitTest,
  listsOf,
  newestAt,
  reduceRow,
  reductionText,
  stateRuns,
  worstIn,
  type Mark,
  type Run,
} from './stateRuns';

const K = '00000000000000a1';
const W: TimeWindow = { fromMs: 0, toMs: 6000 };
const STEP = 1000;

function series(ts: readonly number[], vs: readonly number[], key = K): SeriesFrame {
  return {
    key,
    labels: { job: key },
    timestamps: Float64Array.from(ts),
    values: Float64Array.from(vs),
  };
}

const grid = (n: number, step = STEP, from = 0): number[] =>
  Array.from({ length: n }, (_, i) => from + i * step);

const shape = (rs: readonly Run[]): [string, [number, number]][] =>
  rs.map((r) => [r.text, [r.fromMs, r.toMs]]);

const state = (value: number, text: string, s: HealthState): ValueMapping => ({
  match: { kind: 'value', value },
  text,
  colour: { role: 'state', state: s },
});
const cat = (value: number, text: string, index: number): ValueMapping => ({
  match: { kind: 'value', value },
  text,
  colour: { role: 'series', index },
});
const nan = (text: string): ValueMapping => ({
  match: { kind: 'nan' },
  text,
  colour: { role: 'state', state: 'unknown' },
});

const alerts = (k: Extract<Mark, { kind: 'reduction' }>) =>
  k.alerts.map((r) => [r.state, r.fromMs, r.toMs]);

/** One row's runs (series 0). */
const row = (s: SeriesFrame, m: readonly ValueMapping[], step = STEP, w = W, panel = 'P'): Run[] =>
  stateRuns(panel, [s], m, step, w);

describe('stateRuns', () => {
  it('F1 merges equal states and marks NaN', () => {
    const rs = row(series(grid(6), [0, 0, 1, 1, NaN, 1]), []);
    expect(shape(rs)).toEqual([
      ['0', [0, 2000]],
      ['1', [2000, 4000]],
      ['no data', [4000, 5000]],
      ['1', [5000, 6000]],
    ]);
    expect(rs[2]?.pattern).toBe('hatch');
    expect(rs[2]?.state).toBe('unknown');
  });

  it('F2 merges by display state and keeps part values', () => {
    const w = { fromMs: 0, toMs: 3000 };
    const s = series(grid(3), [1, 2, 1]);
    const rs = row(s, [state(1, 'down', 'failing'), state(2, 'down', 'failing')], STEP, w);
    expect(shape(rs)).toEqual([['down', [0, 3000]]]);
    const r = rs[0];
    expect(r?.mixed).toBe(true);
    expect(r?.distinct).toEqual([1, 2]);
    expect(r?.samples).toBe(3);
    expect(r?.parts.map((p) => [p.value, p.mapping, p.fromMs, p.toMs])).toEqual([
      [1, 0, 0, 1000],
      [2, 1, 1000, 2000],
      [1, 0, 2000, 3000],
    ]);
    const split = row(s, [state(1, 'down', 'failing'), state(2, 'error', 'failing')], STEP, w);
    expect(split).toHaveLength(3);
    expect(split.every((x) => !x.mixed)).toBe(true);
  });

  it('F3 gaps are no data', () => {
    expect(shape(row(series([2000, 3000], [0, 0]), []))).toEqual([
      ['no data', [0, 2000]],
      ['0', [2000, 4000]],
      ['no data', [4000, 6000]],
    ]);
    expect(shape(row(series([0, 1000, 4000], [0, 0, 0]), []))).toEqual([
      ['0', [0, 2000]],
      ['no data', [2000, 4000]],
      ['0', [4000, 5000]],
      ['no data', [5000, 6000]],
    ]);
    const short = row(series(grid(5), [0, 0, 0, 0, 0]), [], STEP, { fromMs: 0, toMs: 5500 });
    expect(shape(short)).toEqual([['0', [0, 5000]]]);
  });

  it('F4 empty series is no data', () => {
    expect(shape(row(series([], []), []))).toEqual([['no data', [0, 6000]]]);
    expect(shape(row(series([], []), [], STEP, { fromMs: 0, toMs: 500 }))).toEqual([
      ['no data', [0, 500]],
    ]);
  });

  it('F5 stopped source', () => {
    const ts = grid(42, 15_000); // 0 … 615 000
    const rs = row(
      series(
        ts,
        ts.map(() => 1),
      ),
      [],
      15_000,
      { fromMs: 0, toMs: 900_000 },
    );
    expect(shape(rs)).toEqual([
      ['1', [0, 630_000]],
      ['no data', [630_000, 900_000]],
    ]);
  });

  it('F7 nan mapping relabels only', () => {
    const w = { fromMs: 0, toMs: 3000 };
    const rs = row(series(grid(3), [1, NaN, 1]), [nan('offline')], STEP, w);
    expect(shape(rs)).toEqual([
      ['1', [0, 1000]],
      ['offline', [1000, 2000]],
      ['1', [2000, 3000]],
    ]);
    expect(rs[1]?.pattern).toBe('hatch');
    expect(rs[1]?.state).toBe('unknown');
    expect(rs[1]?.parts[0]?.mapping).toBe(0);
    const gap = row(series([0, 2000], [1, 1]), [nan('offline')], STEP, w);
    expect(shape(gap)).toEqual([
      ['1', [0, 1000]],
      ['offline', [1000, 2000]],
      ['1', [2000, 3000]],
    ]);
  });

  it('F8 clips to the window', () => {
    const w = { fromMs: 500, toMs: 3000 };
    expect(shape(row(series([0, 1000, 2000], [0, 0, 1]), [], STEP, w))).toEqual([
      ['0', [500, 2000]],
      ['1', [2000, 3000]],
    ]);
    const parts = coverage(series([-2000, 1000, 2000], [5, 0, 1]), [], STEP, w);
    expect(parts.some((p) => p.value === 5)).toBe(false);
  });

  it('F10 categories never share a non-colour channel', () => {
    // v1 and v4 share index 2; v2 and v5 share index 5.
    const idx = [2, 5, 0, 2, 5, 1, 3, 4, 6];
    const m = idx.map((index, i) => cat(i + 1, `v${String(i + 1)}`, index));
    const all = row(series(grid(7), [1, 2, 3, 4, 5, 6, 7]), m, STEP, { fromMs: 0, toMs: 7000 });
    expect(all.map((r) => r.pattern)).toEqual([...CATEGORY_PATTERNS]);
    expect(new Set(all.map((r) => r.pattern)).size).toBe(7);
    const w = { fromMs: 0, toMs: 5000 };
    const rs = row(series(grid(5), [7, 8, 9, 8, 1]), m, STEP, w);
    expect(shape(rs)).toEqual([
      ['v7', [0, 1000]],
      ['other (2)', [1000, 4000]],
      ['v1', [4000, 5000]],
    ]);
    const other = rs[1];
    expect(other?.mixed).toBe(true);
    expect(other?.texts).toEqual(['v8', 'v9']);
    expect(other?.colour).toEqual({ role: 'other' });
    expect(other?.pattern).toBe('grid');
    expect(other?.other).toBe(true);
    expect(other?.parts.map((p) => [p.text, p.displayText, p.inOther])).toEqual([
      ['v8', 'other (2)', true],
      ['v9', 'other (2)', true],
      ['v8', 'other (2)', true],
    ]);
    expect(other?.parts.every((p) => p.displayColour.role === 'other')).toBe(true);
  });

  it('F16 vanished beats nan text', () => {
    const a = series(grid(6), [NaN, NaN, NaN, NaN, NaN, NaN]);
    const b: SeriesFrame = {
      ...series([], [], '00000000000000b2'),
      vanished: true,
    };
    const rs = stateRuns('P', [a, b], [nan('offline')], STEP, W);
    expect(shape(rs.filter((r) => r.series === 0))).toEqual([['offline', [0, 6000]]]);
    expect(shape(rs.filter((r) => r.series === 1))).toEqual([['no longer returned', [0, 6000]]]);
  });
});

/**
 * F9's pixel (w [0, 1 000), 10 px: 100 ms a pixel) holding three short runs, then a wide ok run:
 * ok [0,30), `mid` [30,80) and `last` [80,100).
 */
function pixelRow(mid: number, last: number): Run[] {
  const m = [
    state(0, 'ok', 'ok'),
    cat(2, 'v2', 1),
    state(9, 'failing', 'failing'),
    state(5, 'watch', 'watch'),
  ];
  return row(series([0, 30, 80, 100], [0, mid, last, 0]), m, STEP, { fromMs: 0, toMs: 1000 });
}
const PIXEL_W = { fromMs: 0, toMs: 1000 };

describe('reduceRow', () => {
  it('F9 reduction marks claim no identity', () => {
    const marks = reduceRow('P', pixelRow(2, 7), PIXEL_W, 10);
    expect(marks.map((k) => k.kind)).toEqual(['reduction', 'run']);
    const r = marks[0];
    if (r?.kind !== 'reduction') expect.fail('no reduction');
    expect(r.facts.text).toBe('3 states');
    expect(r.facts.texts).toEqual(['ok', 'v2', '7']);
    expect(r.alerts).toEqual([]);
    const failing = reduceRow('P', pixelRow(2, 9), PIXEL_W, 10)[0];
    if (failing?.kind !== 'reduction') expect.fail('no reduction');
    expect(alerts(failing)).toEqual([['failing', 80, 100]]);
    const both = reduceRow('P', pixelRow(5, 9), PIXEL_W, 10);
    const c = both[0];
    if (c?.kind !== 'reduction') expect.fail('no reduction');
    // Each in its place, the worst last: drawn on top (#857).
    expect(alerts(c)).toEqual([
      ['watch', 30, 80],
      ['failing', 80, 100],
    ]);
    expect(reductionText([both])).toBe('1 reduced marks (3 parts): hover or zoom to identify');
  });

  it('F9b hit-test inside a reduction', () => {
    const marks = reduceRow('P', pixelRow(2, 9), PIXEL_W, 10);
    const h = hitTest(marks, 50);
    expect(h?.selected.text).toBe('v2');
    expect([h?.selected.fromMs, h?.selected.toMs]).toEqual([30, 80]);
    expect(h?.selectedRun.text).toBe('v2');
    expect(h?.reason).toBe('reduced');
    expect(h?.displayed).toMatchObject({
      fromMs: 0,
      toMs: 100,
      text: '3 states',
      state: 'failing',
      texts: ['ok', 'v2', 'failing'],
    });
    const at90 = hitTest(marks, 90);
    expect(at90?.selected.text).toBe('failing');
    expect(at90?.displayed).toEqual(h?.displayed);
    const wide = hitTest(marks, 500);
    expect(wide?.reason).toBe('covers');
    expect(wide?.displayed.text).toBe('ok');
    expect(hitTest(marks, 1000)).toBeNull();
  });

  it('F11 reduction is disclosed', () => {
    const m = [state(0, 'ok', 'ok'), cat(2, 'v2', 1), state(9, 'failing', 'failing')];
    const s = series([0, 30, 80, 100, 3000, 3400], [0, 2, 9, 0, 2, 0]);
    const w = { fromMs: 0, toMs: 10_000 };
    const rs = row(s, m, 10_000, w);
    expect(reductionText([reduceRow('P', rs, w, 100)])).toBe(
      '2 reduced marks (4 parts): hover or zoom to identify',
    );
    expect(reductionText([reduceRow('P', rs, w, 100_000)])).toBeNull();
  });

  it('F13 reduction works on runs, not samples', () => {
    const m = [state(0, 'ok', 'ok'), state(1, 'failing', 'failing')];
    const vs = [
      ...Array<number>(200).fill(0),
      1,
      1,
      ...Array<number>(200).fill(0),
      ...Array<number>(100).fill(1),
    ];
    const w = { fromMs: 0, toMs: 502 };
    const rs = row(series(grid(502, 1), vs), m, 1, w);
    expect(shape(rs)).toEqual([
      ['ok', [0, 200]],
      ['failing', [200, 202]],
      ['ok', [202, 402]],
      ['failing', [402, 502]],
    ]);
    const marks = reduceRow('P', rs, w, 502);
    expect(marks.map((k) => k.kind)).toEqual(['run', 'reduction', 'run', 'run']);
    const r = marks[1];
    if (r?.kind !== 'reduction') expect.fail('no reduction');
    expect(r.facts.text).toBe('1 state');
    expect([r.facts.fromMs, r.facts.toMs]).toEqual([200, 202]);
    expect(alerts(r)).toEqual([['failing', 200, 202]]);
    const last = marks[3];
    expect(last?.kind === 'run' && last.run.pattern).toBe('solid');

    // Two failures close together: one reduction, each in its place.
    const close = [
      ...Array<number>(600).fill(0),
      1,
      1,
      0,
      0,
      0,
      1,
      1,
      ...Array<number>(100).fill(0),
    ];
    const cw = { fromMs: 0, toMs: close.length };
    const cm = reduceRow(
      'P',
      row(series(grid(close.length, 1), close), m, 1, cw),
      cw,
      close.length,
    );
    const reds = cm.filter((k) => k.kind === 'reduction');
    expect(reds).toHaveLength(1);
    const cr = reds[0];
    if (cr?.kind !== 'reduction') expect.fail('no reduction');
    expect(cr.facts.text).toBe('3 states');
    expect([cr.facts.fromMs, cr.facts.toMs]).toEqual([600, 607]);
    expect(alerts(cr)).toEqual([
      ['failing', 600, 602],
      ['failing', 605, 607],
    ]);

    // Far apart: an ok run of 20 px between them gives two reductions, each with its own.
    const far = [
      ...Array<number>(600).fill(0),
      1,
      1,
      ...Array<number>(20).fill(0),
      1,
      1,
      ...Array<number>(100).fill(0),
    ];
    const fw = { fromMs: 0, toMs: far.length };
    const fm = reduceRow('P', row(series(grid(far.length, 1), far), m, 1, fw), fw, far.length);
    const fr = fm.filter((k): k is Extract<Mark, { kind: 'reduction' }> => k.kind === 'reduction');
    expect(fr.map(alerts)).toEqual([[['failing', 600, 602]], [['failing', 622, 624]]]);
  });
});

/** A row of twelve 2 ms member runs alternating ok / watch, at 1 px a ms, then a wide ok run. */
function twelve(panel = 'P'): { marks: Mark[]; at10: number; at12: number } {
  const m = [
    state(0, 'ok', 'ok'),
    state(5, 'watch', 'watch'),
    state(1, 'down', 'failing'),
    state(2, 'down', 'failing'),
  ];
  const ts: number[] = [];
  const vs: number[] = [];
  let t = 0;
  let at10 = 0;
  let at12 = 0;
  for (let i = 1; i <= 12; i++) {
    if (i === 10) {
      for (const v of [1, 2, 1]) {
        ts.push(t);
        vs.push(v);
        if (v === 2) at10 = t;
        t += 1;
      }
      continue;
    }
    if (i === 12) at12 = t;
    ts.push(t);
    vs.push(i % 2 === 1 ? 0 : 5);
    t += 2;
  }
  ts.push(t);
  vs.push(0);
  const w = { fromMs: 0, toMs: 1000 };
  const rs = row(series(ts, vs), m, 1000, w, panel);
  return { marks: reduceRow(panel, rs, w, 1000), at10, at12 };
}

describe('member lists', () => {
  it('F14 complete member lists', () => {
    const { marks } = twelve();
    const r = marks[0];
    if (r?.kind !== 'reduction') expect.fail('no reduction');
    expect(r.facts.members).toHaveLength(8);
    expect(r.facts.memberCount).toBe(12);
    expect(listsOf(r).members).toHaveLength(12);

    const m = Array.from({ length: 17 }, (_, i) => cat(i + 1, `v${String(i + 1)}`, i % 8));
    const vs = Array.from({ length: 10 }, (_, i) => i + 8);
    const w = { fromMs: 0, toMs: 10_000 };
    const rs = row(series(grid(10), vs), m, STEP, w);
    expect(rs).toHaveLength(1);
    const other = rs[0];
    expect(other?.texts).toHaveLength(8);
    expect(other?.textCount).toBe(10);
    const wide = reduceRow('P', rs, w, 1000)[0];
    if (wide === undefined) expect.fail('no mark');
    expect(listsOf(wide).texts).toEqual(vs.map((v) => `v${String(v)}`));
  });

  it('F15 hit-test reaches every member and part', () => {
    const { marks, at10, at12 } = twelve();
    const h = hitTest(marks, at10);
    expect(h?.selectedRun.text).toBe('down');
    expect(h?.selectedRun.mixed).toBe(true);
    expect([h?.selected.value, h?.selected.mapping, h?.selected.text]).toEqual([2, 3, 'down']);
    expect(h?.reason).toBe('reduced');
    expect(h?.displayed.text).toBe('12 states');
    const beyond = hitTest(marks, at12);
    expect(beyond?.selectedRun.fromMs).toBe(at12);
    expect(beyond?.selectedRun.text).toBe('watch');
  });

  it('F17 run ids are unique per panel', () => {
    const p1 = twelve('P1').marks[0];
    const p2 = twelve('P2').marks[0];
    if (p1?.kind !== 'reduction' || p2?.kind !== 'reduction') expect.fail('no reduction');
    expect(p1.facts.runId).toBe(`P1:${K}:r0`);
    expect(p2.facts.runId).toBe(`P2:${K}:r0`);
    expect(p1.runs[1]?.runId).toBe(`P1:${K}:2`);
  });
});

describe('worstIn (#857)', () => {
  it('stops at the window’s end: thousands of alerts after it cost nothing', () => {
    const n = 50_000;
    const ts = Float64Array.from({ length: n }, (_, i) => i * STEP);
    const alerts = Array.from({ length: n - 10 }, (_, i) => [i + 10, 'failing'] as const);
    const t0 = performance.now();
    for (let k = 0; k < 500; k++) expect(worstIn(ts, alerts, STEP, { fromMs: 0, toMs: 9_500 })).toBeNull(); // prettier-ignore
    // A search per alert took minutes.
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(worstIn(ts, alerts, STEP, { fromMs: 0, toMs: 10_000 }, 10_000)).toBe('failing');
    // Drawn in the window before (a refresh's glide).
    expect(worstIn(ts, alerts, STEP, { fromMs: 0, toMs: 8_500 }, 10_000)).toBe('failing');
    expect(worstIn(ts, alerts, STEP, { fromMs: 0, toMs: 10_000 })).toBeNull();
    expect(worstIn(ts, alerts, STEP, { fromMs: 0, toMs: 10_500 })).toBe('failing');
  });

  const A = 2000;
  it.each([
    ['first load', A, A, A, true],
    ['a refresh asked for, the old answer', A, A, 2500, true],
    ['its glide', A, 1700, A, true],
    ['held under the pointer', A, 1500, A, true],
    ['panned or zoomed away', A, 1500, 1500, false],
    ['a refused refresh: the sample covers the time after it', A, 2500, 2500, false],
    ['a fixed window, or a value that covers its step', undefined, A, A, false],
  ] as const)('the newest value counts: %s', (_n, asOfMs, drawnTo, setTo, counts) => {
    expect(newestAt(asOfMs, drawnTo, setTo)).toBe(counts ? A : undefined);
  });
});
