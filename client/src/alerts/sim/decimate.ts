/**
 * The chart's decimation of a backtest series (#673 §3.3, §4.2; r3 #1): per bucket of
 * ceil(n / buckets) ticks, each maximal finite run's least and greatest value at their own ticks
 * in time order (one point when they are the same tick), and a NaN point at the first tick of
 * every NaN run, a bucket's edges cutting runs. No line joins samples across missing data, the
 * extremes are kept, and the output has at most n points (2 per finite run, 1 per NaN run).
 */
export function decimate(
  startMs: number,
  stepMs: number,
  v: Float64Array,
  buckets: number,
): { ts: Float64Array; vs: Float64Array } {
  const n = v.length;
  const size = Math.max(1, Math.ceil(n / Math.max(1, buckets)));
  const ts: number[] = [];
  const vs: number[] = [];
  const push = (i: number, x: number): void => {
    ts.push(startMs + i * stepMs);
    vs.push(x);
  };
  for (let b = 0; b < n; b += size) {
    const end = Math.min(n, b + size);
    let i = b;
    while (i < end) {
      const x = v[i] ?? NaN;
      if (Number.isNaN(x)) {
        push(i, NaN);
        while (i < end && Number.isNaN(v[i] ?? NaN)) i++;
        continue;
      }
      let lo = i;
      let hi = i;
      while (i < end && !Number.isNaN(v[i] ?? NaN)) {
        const y = v[i] ?? NaN;
        if (y < (v[lo] ?? NaN)) lo = i;
        if (y > (v[hi] ?? NaN)) hi = i;
        i++;
      }
      if (lo === hi) push(lo, v[lo] ?? NaN);
      else if (lo < hi) {
        push(lo, v[lo] ?? NaN);
        push(hi, v[hi] ?? NaN);
      } else {
        push(hi, v[hi] ?? NaN);
        push(lo, v[lo] ?? NaN);
      }
    }
  }
  return { ts: Float64Array.from(ts), vs: Float64Array.from(vs) };
}
