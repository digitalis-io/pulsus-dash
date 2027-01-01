/** The line of a small chart, in a square of 1,000 by 1,000 that is stretched to its place. */
export const SIDE = 1000;
/** Of the greatest value: what moves less than this is flat, not a wild line. */
const FLAT = 0.001;

export interface MiniPath {
  readonly line: string;
  /** What is under the line, for a soft fill. */
  readonly area: string;
}

const NOTHING: MiniPath = { line: '', area: '' };

/**
 * From the lowest value at the bottom to the highest on top; null is a gap. `isCalm`: the height is at least the greatest
 * value, so that small changes look small.
 */
export function miniPath(points: readonly (number | null)[], isCalm = false): MiniPath {
  const values = points.filter((v) => v !== null);
  if (values.length === 0) return NOTHING;
  const most = Math.max(...values.map(Math.abs));
  const [least, high] = [Math.min(...values), Math.max(...values)];
  // As much above it as below, so that it stays in the middle.
  const rest = isCalm ? Math.max(0, most - (high - least)) / 2 : 0;
  const low = least - rest;
  const span = high + rest - low;
  const isFlat = span <= FLAT * most;
  const step = SIDE / Math.max(1, points.length - 1);
  // What never changes stands in the middle, so that it isn't taken for nothing; nothing but zero is at the bottom.
  const flat = most === 0 ? SIDE : SIDE / 2;
  const y = (v: number) => (isFlat ? flat : Math.round(SIDE - ((v - low) / span) * SIDE));

  const runs: (readonly [x: number, y: number])[][] = [];
  let isGap = true;
  points.forEach((v, i) => {
    if (v !== null) {
      if (isGap) runs.push([]);
      runs.at(-1)?.push([i * step, y(v)]);
    }
    isGap = v === null;
  });
  let line = '';
  let area = '';
  for (const run of runs) {
    const [first] = run;
    if (first === undefined) continue;
    // One point alone would be nothing to see.
    const [x, h] = first;
    const dash = 0.4 * step;
    const seen =
      run.length > 1
        ? run
        : [[Math.max(0, x - dash), h] as const, [Math.min(SIDE, x + dash), h] as const];
    const path = seen.map(([px, py]) => `${String(Math.round(px))} ${String(py)}`).join('L');
    const [from, to] = [seen[0]?.[0] ?? 0, seen.at(-1)?.[0] ?? 0].map((v) => String(Math.round(v)));
    line += `M${path}`;
    area += `M${from} ${String(SIDE)}L${path}L${to} ${String(SIDE)}Z`;
  }
  return { line, area };
}
