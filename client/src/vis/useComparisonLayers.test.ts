/**
 * unit:comparison-layers (#69 Part 1, plan §4.5, §5; VIZ-147): one series in 3D over
 * [10 d, 10 d + 6 h] runs the panel query at −86 400 000 and −604 800 000 ms and shifts the
 * samples forward by the same; nothing runs in 2D or with two series; leaving 3D cancels the runs.
 */
import { describe, expect, it } from 'vitest';
import type { ComparisonLayer, SeriesFrame } from '../data/frames';
import type { TimeWindow } from '../engine/api';
import { ComparisonRunner } from './useComparisonLayers';

const DAY = 86_400_000;
const W: TimeWindow = { fromMs: 10 * DAY, toMs: 10 * DAY + 6 * 3_600_000 };

function fakeRun() {
  const calls: { w: TimeWindow; signal: AbortSignal; resolve: (s: SeriesFrame[]) => void }[] = [];
  const run = (w: TimeWindow, signal: AbortSignal): Promise<SeriesFrame[]> =>
    new Promise((resolve) => {
      calls.push({ w, signal, resolve });
    });
  return { run, calls };
}

const series = (w: TimeWindow): SeriesFrame => ({
  key: '00000000000000c1',
  labels: { pod: 'a' },
  timestamps: new Float64Array([w.fromMs, w.fromMs + 60_000]),
  values: new Float64Array([1, 2]),
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('unit:comparison-layers', () => {
  it('runs at −1d and −7d and shifts the samples forward', async () => {
    const { run, calls } = fakeRun();
    const seen: (readonly ComparisonLayer[])[] = [];
    const r = new ComparisonRunner(run, (l) => seen.push(l));
    r.update({ active: true, seriesCount: 1, window: W, key: 'p1' });
    expect(calls.map((c) => c.w.fromMs - W.fromMs).sort((a, b) => b - a)).toEqual([
      -86_400_000, -604_800_000,
    ]);
    expect(calls.map((c) => c.w.toMs - W.toMs).sort((a, b) => b - a)).toEqual([
      -86_400_000, -604_800_000,
    ]);
    expect(r.layers().map((l) => [l.offset, l.state])).toEqual([
      ['1d', 'loading'],
      ['7d', 'loading'],
    ]);
    for (const c of calls) c.resolve([series(c.w)]);
    await flush();
    const ready = r.layers();
    expect(ready.map((l) => l.state)).toEqual(['ready', 'ready']);
    for (const l of ready) {
      const off = l.offset === '1d' ? DAY : 7 * DAY;
      expect(l.series?.timestamps[0]).toBe(W.fromMs - off + off);
      expect(l.series?.values[1]).toBe(2);
    }
    expect(seen.length).toBeGreaterThan(0);
  });

  it('runs nothing in 2D or with two series', () => {
    const { run, calls } = fakeRun();
    const r = new ComparisonRunner(run, () => undefined);
    r.update({ active: false, seriesCount: 1, window: W, key: 'p1' });
    r.update({ active: true, seriesCount: 2, window: W, key: 'p1' });
    expect(calls).toHaveLength(0);
    expect(r.layers()).toEqual([]);
  });

  it('leaving 3D cancels the runs', () => {
    const { run, calls } = fakeRun();
    const r = new ComparisonRunner(run, () => undefined);
    r.update({ active: true, seriesCount: 1, window: W, key: 'p1' });
    expect(calls).toHaveLength(2);
    r.update({ active: false, seriesCount: 1, window: W, key: 'p1' });
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    expect(r.layers()).toEqual([]);
  });

  it('a failed run keeps the other and names its reason', async () => {
    const calls: { w: TimeWindow; ok: (s: SeriesFrame[]) => void; no: (e: Error) => void }[] = [];
    const r = new ComparisonRunner(
      (w) =>
        new Promise((ok, no) => {
          calls.push({ w, ok, no });
        }),
      () => undefined,
    );
    r.update({ active: true, seriesCount: 1, window: W, key: 'p1' });
    const [a, b] = [...calls].sort((x, y) => y.w.fromMs - x.w.fromMs);
    a?.ok([series(a.w)]);
    b?.no(new Error('upstream timeout'));
    await flush();
    expect(r.layers().map((l) => [l.offset, l.state, l.reason ?? null])).toEqual([
      ['1d', 'ready', null],
      ['7d', 'failed', 'upstream timeout'],
    ]);
  });
});
