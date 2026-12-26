/** unit:newest-age (#865, T22-003): which panels tell the age of their newest value, and from when on. */
import { describe, expect, it } from 'vitest';
import type { ExploreResult } from '../vis/autovis';
import { oldNewest } from './newestAge';

const MIN = 60_000;
const H = 60 * MIN;
const NOW = Date.UTC(2026, 10, 19, 13);
const EMPTY = { truncated: false, warnings: [], infos: [], queryId: null, dataAgeMs: null, readCache: null, readCacheThroughMs: null }; // prettier-ignore

/** Series whose last finite values are `ages` before now, on a grid of `stepMs` that goes on to now. */
const range = (stepMs: number, ...ages: number[]): ExploreResult => ({
  kind: 'series',
  source: 'range',
  stepMs,
  asOfMs: NOW,
  completeness: EMPTY,
  series: ages.map((age, i) => ({
    key: String(i),
    labels: {},
    timestamps: new Float64Array([NOW - age - stepMs, NOW - age, NOW]),
    values: new Float64Array([1, 2, NaN]),
  })),
});
/** What `oldNewest` gives: the value's time and how long before the answer's end that is. */
const old = (ageMs: number) => ({ atMs: NOW - ageMs, ageMs });
const stat = (r: ExploreResult | undefined) => oldNewest('stat', undefined, r);

describe('unit:newest-age', () => {
  it.each([
    'stat',
    'gauge',
    'bullet',
    'bargauge',
    'barchart',
    'pie',
    'geomap',
    'table',
    'stateTimeline',
  ])('%s: the newest value is 3 h old', (vis) => {
    expect(oldNewest(vis, undefined, range(H, 3 * H))).toEqual(old(3 * H));
  });

  it.each(['line', 'bars', 'heatmap', 'histogram', undefined])('%s shows its times', (vis) => {
    expect(oldNewest(vis, undefined, range(H, 3 * H))).toBeNull();
  });

  it('older than two steps and than 10 minutes', () => {
    // 24 h: about 5 min. 7 d: 10 to 20 min in steps of 10. 30 d: 2 to 3 h in steps of 30 min.
    expect(stat(range(2 * MIN, 5.5 * MIN))).toBeNull();
    expect(stat(range(10 * MIN, 19 * MIN))).toBeNull();
    expect(stat(range(30 * MIN, 2.5 * H))).toEqual(old(2.5 * H));
    expect(stat(range(2 * MIN, 10 * MIN))).toBeNull();
    expect(stat(range(2 * MIN, 12 * MIN))).toEqual(old(12 * MIN));
  });

  it('one series that goes on is enough', () => {
    expect(stat(range(MIN, 3 * H, 0))).toBeNull();
    expect(stat(range(MIN, 3 * H, 2 * H))).toEqual(old(2 * H));
  });

  it('only a last value: any other reducer is of the whole range', () => {
    const r = range(MIN, 3 * H);
    expect(oldNewest('stat', { reducer: 'mean' }, r)).toBeNull();
    expect(oldNewest('stat', { reducer: 'last' }, r)).toEqual(old(3 * H));
    expect(oldNewest('table', { reducers: ['max', 'mean'] }, r)).toBeNull();
    expect(oldNewest('table', { reducers: ['max', 'last'] }, r)).toEqual(old(3 * H));
    // A row per time has its time.
    expect(oldNewest('table', { rows: 'time' }, r)).toBeNull();
  });

  it('nothing without a range answer or a value', () => {
    expect(stat(undefined)).toBeNull();
    expect(stat({ ...range(MIN, 3 * H), source: 'instant' } as ExploreResult)).toBeNull();
    // Not asked for up to now.
    const { asOfMs: _, ...past } = range(MIN, 3 * H) as Extract<ExploreResult, { kind: 'series' }>;
    expect(stat(past)).toBeNull();
    expect(stat({ kind: 'string', value: 'x', completeness: EMPTY })).toBeNull();
    expect(stat(range(MIN))).toBeNull();
  });
});
