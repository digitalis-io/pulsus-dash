/** unit:state-runs (T21-008 (b)): the state timeline's key memory, F6, F16 and F18. */
import { describe, expect, it } from 'vitest';
import type { Completeness } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { stateRuns } from '../vis/transforms/stateRuns';
import { VanishedKeys } from './vanished';

const A = '00000000000000a1';
const B = '00000000000000b2';
const W = { fromMs: 0, toMs: 6000 };
const ts = Float64Array.from([0, 1000, 2000, 3000, 4000, 5000]);
const s = (key: string, v = 1): SeriesFrame => ({
  key,
  labels: { job: key },
  timestamps: ts,
  values: new Float64Array(6).fill(v),
});
const COMPLETE: Completeness = EMPTY_COMPLETENESS;
const TRUNCATED: Completeness = { ...EMPTY_COMPLETENESS, truncated: true };
const WARNED: Completeness = { ...EMPTY_COMPLETENESS, warnings: ['partial'] };

const keys = (xs: readonly SeriesFrame[]) => xs.map((x) => [x.key, x.vanished === true]);
const texts = (xs: readonly SeriesFrame[]) =>
  stateRuns(
    'P',
    xs,
    [{ match: { kind: 'nan' }, text: 'offline', colour: { role: 'state', state: 'unknown' } }],
    1000,
    W,
  ).map((r) => [r.key, r.text, r.fromMs, r.toMs]);

describe('VanishedKeys', () => {
  it('F6 vanished keys stay Unknown', () => {
    const m = new VanishedKeys();
    expect(keys(m.apply('q1', [s(A), s(B)], COMPLETE))).toEqual([
      [A, false],
      [B, false],
    ]);
    const r2 = m.apply('q1', [s(A)], COMPLETE);
    expect(keys(r2)).toEqual([
      [A, false],
      [B, true],
    ]);
    expect(texts(r2)).toContainEqual([B, 'no longer returned', 0, 6000]);
    expect(keys(m.apply('q1', [s(A)], COMPLETE))).toEqual([
      [A, false],
      [B, true],
    ]);
    expect(keys(m.apply('q1', [s(A), s(B)], COMPLETE))).toEqual([
      [A, false],
      [B, false],
    ]);
    expect(keys(m.apply('q2', [s(A)], COMPLETE))).toEqual([[A, false]]);
  });

  it('F16 vanished beats nan text', () => {
    const m = new VanishedKeys();
    m.apply('q', [s(A), s(B)], COMPLETE);
    const r2 = m.apply('q', [s(A, NaN)], COMPLETE);
    expect(texts(r2)).toEqual([
      [A, 'offline', 0, 6000],
      [B, 'no longer returned', 0, 6000],
    ]);
  });

  it('F18 only complete refreshes mark vanished', () => {
    const m = new VanishedKeys();
    m.apply('q', [s(A), s(B)], COMPLETE);
    expect(keys(m.apply('q', [s(A)], TRUNCATED))).toEqual([[A, false]]);
    expect(keys(m.apply('q', [s(A)], WARNED))).toEqual([[A, false]]);
    const r3 = m.apply('q', [s(A)], COMPLETE);
    expect(keys(r3)).toEqual([
      [A, false],
      [B, true],
    ]);
    const b = r3[1];
    expect(b?.timestamps).toBeInstanceOf(Float64Array);
    expect(b?.timestamps.length).toBe(0);
    expect(b?.values.length).toBe(0);
    expect(b?.labels).toEqual({ job: B });
  });
});
