/** Pixel by pixel comparison of an engine picture with the native renderer's, without the client's code. */
import type { Rgba } from './png.ts';

/** At most `pixels` may have a channel that is off by more than `over`, of 255. */
export interface Limit {
  readonly over: number;
  readonly pixels: number;
}

/** What differs, and whether it is within every limit. */
export function compareWithin(
  want: Rgba,
  got: Rgba,
  limits: readonly Limit[],
): { readonly isWithin: boolean; readonly out: string } {
  if (want.w !== got.w || want.h !== got.h) return { isWithin: false, out: 'another size' };
  let most = 0;
  const counts = limits.map(() => 0);
  for (let i = 0; i < want.px.length; i += 4) {
    let d = 0;
    for (let c = i; c < i + 3; c++) d = Math.max(d, Math.abs((want.px[c] ?? 0) - (got.px[c] ?? 0)));
    most = Math.max(most, d);
    for (const [k, l] of limits.entries()) if (d > l.over) counts[k] = (counts[k] ?? 0) + 1;
  }
  const over = limits.map(
    (l, k) => `over ${String(l.over)}: ${String(counts[k])} of at most ${String(l.pixels)}`,
  );
  return {
    isWithin: limits.every((l, k) => (counts[k] ?? 0) <= l.pixels),
    out: `largest channel difference ${String(most)}; pixels ${over.join(', ')}`,
  };
}

/** The picture of a chart with one line with its grid painted in the background, the two commonest colours; and how many pixels that was. */
export function withoutGrid(a: Rgba): { readonly picture: Rgba; readonly pixels: number } {
  const at = (i: number): number =>
    ((a.px[i] ?? 0) << 16) | ((a.px[i + 1] ?? 0) << 8) | (a.px[i + 2] ?? 0);
  const counts = new Map<number, number>();
  for (let i = 0; i < a.px.length; i += 4) counts.set(at(i), (counts.get(at(i)) ?? 0) + 1);
  const [ground = [0, 0], grid = [0, 0]] = [...counts].sort((x, y) => y[1] - x[1]);
  const px = Uint8Array.from(a.px);
  for (let i = 0; i < px.length; i += 4)
    if (at(i) === grid[0]) px.set([ground[0] >> 16, (ground[0] >> 8) & 255, ground[0] & 255], i);
  return { picture: { ...a, px }, pixels: grid[1] };
}
