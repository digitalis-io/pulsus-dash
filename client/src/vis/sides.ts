/** What many series come to at each time (T07-044), in numbers alone: `madeUp.ts` makes series of it. Pure. */
import type { SeriesFrame } from '../data/frames';

/** The sides of a range, in the order that they stand in. */
export const SIDES = ['highest', 'average', 'lowest'] as const;
export type Side = (typeof SIDES)[number];

const sameTimes = (a: Float64Array, b: Float64Array): boolean =>
  a === b || (a.length === b.length && a.every((t, i) => t === b[i]));

const isNumber = (v: number): boolean => !Number.isNaN(v);

/** At each time of any of `series`, of the values that `takes` lets in, the sum of their values, how many there are, and the highest and the lowest. */
function steps(series: readonly SeriesFrame[], takes = isNumber) {
  const first = series[0]?.timestamps ?? new Float64Array();
  const isOne = series.every((s) => sameTimes(s.timestamps, first));
  const times = isOne
    ? first
    : Float64Array.from(new Set(series.flatMap((s) => [...s.timestamps]))).sort();
  const at = isOne ? null : new Map([...times].map((t, i) => [t, i]));
  const [sum, n] = [new Float64Array(times.length), new Float64Array(times.length)];
  const high = new Float64Array(times.length).fill(NaN);
  const low = new Float64Array(times.length).fill(NaN);
  for (const { timestamps, values } of series)
    for (let k = 0; k < values.length; k++) {
      const v = values[k] ?? NaN;
      if (!takes(v)) continue;
      const i = at === null ? k : (at.get(timestamps[k] ?? NaN) ?? 0);
      const isFirst = n[i] === 0;
      high[i] = isFirst ? v : Math.max(high[i] ?? v, v);
      low[i] = isFirst ? v : Math.min(low[i] ?? v, v);
      sum[i] = (sum[i] ?? 0) + v;
      n[i] = (n[i] ?? 0) + 1;
    }
  return { times, sum, n, high, low };
}

/** What `series` add up to at each time; NaN where none has a value. `takes`: only the values that it lets in. */
export function sumAt(series: readonly SeriesFrame[], takes?: (v: number) => boolean) {
  const { times: timestamps, sum, n } = steps(series, takes);
  return { timestamps, values: sum.map((v, i) => (n[i] === 0 ? NaN : v)) };
}

/** The highest, the average and the lowest of `series` at each time; NaN where none has a value. */
export function sidesAt(series: readonly SeriesFrame[]): {
  readonly timestamps: Float64Array;
  readonly values: Readonly<Record<Side, Float64Array>>;
} {
  const { times: timestamps, sum, n, high, low } = steps(series);
  const average = sum.map((v, i) => v / (n[i] ?? 0));
  return { timestamps, values: { highest: high, average, lowest: low } };
}
