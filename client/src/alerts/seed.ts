/**
 * The seed of an alert made from a chart (#527 §3.3; ALR-010): what every entry fills before the
 * draft is built. The inspected series (its displayed key, labels and source ref) when there is
 * one, its `entity_id` label, the window the chart showed and a threshold suggested over the
 * series' visible values (over the default ref's when no series was inspected). Pure.
 */
import type { QueryRef } from '../boards/panelQueries';
import type { InspectRequest, Labels } from '../inspector/types';
import type { ExploreResult } from '../vis/autovis';
import type { ExplorePrefill } from './draft';
import { suggestThreshold } from './fromPanel';

export interface AlertSeed {
  readonly series?: { readonly key: string; readonly labels: Labels; readonly ref: QueryRef };
  /** The series' `entity_id` label. */
  readonly entityId?: string;
  readonly window: { readonly fromMs: number; readonly toMs: number };
  /** Over the visible values; null when there are none. */
  readonly threshold: number | null;
  /** The threshold's comparison (#673 drag-to-create); absent = above. */
  readonly op?: 'above' | 'below';
}

/** At most this many label filters on a rule (T16 §5.3 `filters`). */
export const MAX_FILTERS = 20;

const TILES: ReadonlySet<string> = new Set(['stat', 'gauge', 'bullet']);

/** The inspected series of `req`: a point's, a value's that has a key, or that of a tile, which stands for one line as the single number does. */
function seriesOf(req: InspectRequest): { key: string; labels: Labels } | null {
  const t = req.target;
  if (t.type === 'point') return { key: t.key, labels: t.labels };
  if (t.type === 'value' && t.key !== null) return { key: t.key, labels: t.labels };
  if (t.type === 'mark' && TILES.has(t.target.kind) && t.target.members === null) {
    return { key: t.target.mark.key, labels: t.target.mark.labels };
  }
  return null;
}

/**
 * The seed of an inspect: `values(ref, key)` reads the visible values of the displayed series
 * `key` from ref `ref`; `refOf(key)` is the displayed series' source ref.
 */
export function seedFromInspect(
  req: InspectRequest,
  values: (ref: QueryRef, key?: string) => number[],
  refOf: (key: string) => QueryRef,
): AlertSeed {
  const window = { fromMs: req.origin.window.fromMs, toMs: req.origin.window.toMs };
  const s = seriesOf(req);
  if (s === null) return { window, threshold: null };
  const ref = refOf(s.key);
  const entity = s.labels['entity_id'];
  return {
    series: { key: s.key, labels: s.labels, ref },
    ...(entity === undefined || entity === '' ? {} : { entityId: entity }),
    window,
    threshold: suggestThreshold(values(ref, s.key), 'above'),
  };
}

/** The labels "Only this series" adds: the series' labels but `__name__`. */
export function matcherLabels(labels: Labels): [string, string][] {
  return Object.entries(labels).filter(([k]) => k !== '__name__');
}

/**
 * `filters` with the series' labels added after them (`on`) or removed (`!on`), each label and
 * value once; `tooMany` when adding would pass `MAX_FILTERS` (nothing is added then).
 */
export function withSeriesFilters(
  filters: readonly { readonly label: string; readonly value: string }[],
  labels: Labels,
  on: boolean,
): { readonly filters: { label: string; value: string }[]; readonly tooMany: boolean } {
  const pairs = matcherLabels(labels);
  const same = (f: { label: string; value: string }, [k, v]: [string, string]) =>
    f.label === k && f.value === v;
  if (!on) {
    return { filters: filters.filter((f) => !pairs.some((p) => same(f, p))), tooMany: false };
  }
  const out = [...filters];
  for (const p of pairs) {
    if (!out.some((f) => same(f, p))) out.push({ label: p[0], value: p[1] });
  }
  return out.length > MAX_FILTERS
    ? { filters: [...filters], tooMany: true }
    : { filters: out, tooMany: false };
}

/** The finite values of the series `key` of an Explore result (none for another kind). */
export function seriesValuesOf(result: ExploreResult | undefined, key?: string): number[] {
  if (result?.kind !== 'series' || key === undefined) return [];
  const s = result.series.find((x) => x.key === key);
  return s === undefined ? [] : Array.from(s.values).filter((v) => Number.isFinite(v));
}

/** Explore's prefill with an inspect's seed (#527 §3.3): the series, its entity, the threshold. */
export function prefillWithSeed(p: ExplorePrefill, seed: AlertSeed): ExplorePrefill {
  return {
    ...p,
    ...(seed.series === undefined ? {} : { series: { labels: seed.series.labels } }),
    ...(seed.entityId === undefined ? {} : { entityId: seed.entityId }),
    ...(seed.threshold === null ? {} : { threshold: seed.threshold }),
  };
}
