/**
 * The time of a panel's newest value when it stands for the current one and is clearly out of date (T22-003, #865):
 * PulsusDB leaves the newest part out of the answers for long ranges.
 */
import type { PanelVis } from '../api/types';
import type { ExploreResult } from '../vis/autovis';

/** The kinds that show a value without its time. */
const KINDS = /^(stat|gauge|bullet|bargauge|barchart|pie|geomap|table|stateTimeline)$/;

/** A value is out of date past this and two steps: 24 h ranges end about 5 minutes before now, and aren't. */
const OLD_MS = 600_000;

/**
 * See the module comment: the time of the newest value of `r`, the answer of a panel drawn as `vis`, and how long before
 * the end of the window it was asked for (`asOfMs`) that is, so it stays the same until another answer shows. Null when a
 * series goes on, for a reducer other than `last`, an instant answer and a kind that shows its times.
 */
export function oldNewest(
  vis: string | undefined,
  options: PanelVis['options'],
  r: ExploreResult | undefined,
): { readonly atMs: number; readonly ageMs: number } | null {
  if (
    vis === undefined ||
    !KINDS.test(vis) ||
    r?.kind !== 'series' ||
    r.source !== 'range' ||
    r.asOfMs === undefined
  ) {
    return null;
  }
  const by = vis === 'table' ? options?.reducers : [options?.reducer ?? 'last'];
  if (by !== undefined && by.length > 0 && !by.includes('last')) return null;
  if (vis === 'table' && options?.rows === 'time') return null;
  let newest = -Infinity;
  for (const s of r.series) {
    let i = s.values.length - 1;
    while (i >= 0 && !Number.isFinite(s.values[i])) i -= 1;
    newest = Math.max(newest, s.timestamps[i] ?? -Infinity);
  }
  const ageMs = r.asOfMs - newest;
  const old = ageMs > Math.max(OLD_MS, 2 * (r.stepMs ?? 0));
  return old && newest > -Infinity ? { atMs: newest, ageMs } : null;
}
