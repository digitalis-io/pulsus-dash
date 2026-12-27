import type { LineStyleOptions, VisOptions } from '../api/types';

/**
 * `set` over `base`, key by key (#565): a later override's style over an earlier one's, or a series'
 * own over the panel's. A choice of missing values brings its span with it, so `connect` over
 * "connect below 5 min" connects across every gap. On its own: the fields' resolver loads with the
 * shell, the rest of `style.ts` with the charts.
 */
export function overStyle<T extends LineStyleOptions | VisOptions>(
  base: T | null | undefined,
  set: LineStyleOptions,
): T {
  const out = { ...base, ...set } as T;
  if (set.nulls !== undefined && set.connectBelowMs === undefined) delete out.connectBelowMs;
  return out;
}
