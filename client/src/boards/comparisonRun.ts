/**
 * The 3D view's day and week layers through the range store (#819, ADR-0087): asked for in the
 * requests that the current data takes, so they have its level of detail. What the panel has already
 * (the window before it is fetched ahead) and what a refresh didn't change aren't asked for again.
 */
import { bucketOf, bucketsOf, windowsOf, RUN_BUCKETS } from '../data/buckets';
import type { SeriesFrame } from '../data/frames';
import { StoreBypass, type RangeStore, type RangeView } from '../data/rangeStore';
import { promGridAt } from '../data/step';
import type { TimeWindow } from '../engine/api';
import { fromRange } from '../vis/autovis';

let runs = 0;

/** `v` over `w`, with nothing fetched ahead; null without a grid. */
function viewAt(v: RangeView, w: TimeWindow): RangeView | null {
  const { stepMs } = v.id;
  const grid = promGridAt(w.fromMs, w.toMs, stepMs);
  if (grid === null) return null;
  const visible = { k0: bucketOf(grid.startMs, stepMs), k1: bucketOf(grid.endMs, stepMs) + 1 };
  return { ...v, grid, visible, flanks: [], line: false };
}

/**
 * The series of the view `v`'s query over `w`, one request at a time: two layers have two at most, as
 * when each was one request. When the store refuses it (a request too heavy at its length, #811) the
 * current data and its layers become single requests of the window: `reload` asks for the current data
 * again, and the layers' new scope runs them again.
 */
export async function layerSeries(
  store: RangeStore,
  v: RangeView,
  w: TimeWindow,
  signal: AbortSignal,
  reload: () => void,
): Promise<readonly SeriesFrame[]> {
  const at = viewAt(v, w);
  if (at === null) return [];
  const { k0, k1 } = at.visible;
  const owner = `layer:${String(++runs)}`;
  store.retain(owner, at);
  try {
    for (const r of windowsOf(bucketsOf(at.visible), RUN_BUCKETS.get(at.id.stepMs) ?? 1)) {
      const visible = { k0: Math.max(k0, r.k0), k1: Math.min(k1, r.k1) };
      await store.load(owner, { ...at, visible }, signal);
    }
    const result = fromRange((await store.load(owner, at, signal)).visible);
    if (result.kind !== 'series') return [];
    // Copies: posted to the renderer, a part of the store's array would take all of it along.
    return result.series.map((s) => ({ ...s, values: s.values.slice() }));
  } catch (e) {
    if (e instanceof StoreBypass) reload();
    throw e;
  } finally {
    store.release(owner);
  }
}
