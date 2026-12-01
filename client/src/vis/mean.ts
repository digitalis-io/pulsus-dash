/**
 * The mean of a series' samples with the server's arithmetic (#549; T07 §4.15, the stable top-k's
 * mean): a Kahan-compensated sum ÷ n that turns to the compensated incremental mean before the sum
 * would overflow, as PromQL's `avg_over_time`. A reducing panel's `mean` reducer and the ranked
 * selection then agree on which series is higher, also when large values cancel out.
 */

/** One compensated step: `sum + inc` and the new compensation (Neumaier). */
function kahanSumInc(inc: number, sum: number, c: number): [number, number] {
  const t = sum + inc;
  if (!Number.isFinite(t)) return [t, 0];
  if (Math.abs(sum) >= Math.abs(inc)) return [t, c + (sum - t + inc)];
  return [t, c + (inc - t + sum)];
}

/**
 * The mean of `values`. `finite`: of the finite samples only (NaN and ±Inf skipped, the
 * reducers, T22-003). Else NaN is skipped and an infinity counts as `avg_over_time` counts it:
 * +Inf with −Inf is NaN, else the infinity wins. NaN when no sample counts.
 */
export function compensatedMean(values: ArrayLike<number>, finite: boolean): number {
  let posInf = false;
  let negInf = false;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] ?? NaN;
    if (Number.isNaN(v) || (finite && !Number.isFinite(v))) continue;
    count += 1;
    if (v === Infinity) posInf = true;
    else if (v === -Infinity) negInf = true;
  }
  if (count === 0 || (posInf && negInf)) return NaN;
  if (posInf) return Infinity;
  if (negInf) return -Infinity;
  let sum = 0;
  let c = 0;
  let avg = 0;
  let avgC = 0;
  let incremental = false;
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i] ?? NaN;
    if (!Number.isFinite(v)) continue;
    n += 1;
    if (!incremental) {
      const [ns, nc] = kahanSumInc(v, sum, c);
      if (Number.isFinite(ns)) {
        sum = ns;
        c = nc;
        continue;
      }
      incremental = true;
      avg = sum / (n - 1);
      avgC = c / (n - 1);
    }
    const q = (n - 1) / n;
    [avg, avgC] = kahanSumInc(v / n, q * avg, q * avgC);
  }
  return incremental ? avg + avgC : sum / n + c / n;
}
