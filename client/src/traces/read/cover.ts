/** What steps cover together: times in order and apart, and how much of them lies before any moment. */

export interface Cover {
  readonly from: readonly number[];
  readonly to: readonly number[];
  /** How much is covered before each. */
  readonly before: readonly number[];
}

/** Of these steps from `start` to `end`; they come by start. */
export function coverOf(
  steps: Iterable<number>,
  start: (i: number) => number,
  end: (i: number) => number,
): Cover {
  const [from, to, before]: [number[], number[], number[]] = [[], [], []];
  let sum = 0;
  for (const i of steps) {
    const [a, b] = [start(i), end(i)];
    const last = to.length - 1;
    const until = to[last];
    if (until !== undefined && a <= until) {
      if (b > until) {
        sum += b - until;
        to[last] = b;
      }
      continue;
    }
    before.push(sum);
    from.push(a);
    to.push(b);
    sum += b - a;
  }
  return { from, to, before };
}

/** How much of the time up to `at` is covered. */
export function coveredTo({ from, to, before }: Cover, at: number): number {
  let [lo, hi] = [0, from.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((from[mid] ?? 0) < at) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0) return 0;
  const k = lo - 1;
  return (before[k] ?? 0) + Math.min(at, to[k] ?? 0) - (from[k] ?? 0);
}
