/** Picking on raw samples (plan #58 §4.3): hover reads the data, not the drawn columns. */
import { seriesName } from '../../data/frames';
import { formatValue } from '../../i18n/format';
import { t } from '../../i18n/t';
import type { HoverEvent, HoverRow } from '../api';
import type { Span } from './camera';
import type { LayerModel, PickModel } from './draw';
import { seriesColourIndex } from './palette';
import { stateHoverAt } from './stateTimeline';

/** The index of the timestamp nearest `tMs` (binary search; ties → lower index); −1 if empty. */
export function nearestIndex(ts: Float64Array, tMs: number): number {
  const n = ts.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((ts[mid] ?? 0) < tMs) lo = mid + 1;
    else hi = mid;
  }
  // lo is the first index with ts ≥ tMs (or n − 1).
  if (lo > 0 && tMs - (ts[lo - 1] ?? 0) <= (ts[lo] ?? 0) - tMs) return lo - 1;
  return lo;
}

/** The index of the bucket whose start is the last at or before `tMs` (0 before the first). */
export function bucketIndex(ts: Float64Array, tMs: number): number {
  const n = ts.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((ts[mid] ?? 0) <= tMs) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Half the mean sample step of a series; ∞ for one sample. */
function halfStep(ts: Float64Array): number {
  const n = ts.length;
  return n > 1 ? ((ts[n - 1] ?? 0) - (ts[0] ?? 0)) / (n - 1) / 2 : Infinity;
}

/** The end of heatmap column `i`: the next one's start, or the last one's own end (#857). */
export function columnEnd(pick: Extract<PickModel, { kind: 'heatmap' }>, i: number): number {
  return pick.ref[i + 1] ?? pick.toMs;
}

/** The steps heatmap column `i` is the highest of, when more than one. */
export function columnSteps(
  pick: Extract<PickModel, { kind: 'heatmap' }>,
  i: number,
): { readonly steps?: number } {
  const steps = pick.steps?.[i] ?? 1;
  return steps > 1 ? { steps } : {};
}

/** The time shown for bar `i` of `ref` (#849): of the step it shows, its start (counts) or its end. */
export function barTime(pick: Extract<PickModel, { kind: 'bars' }>, i: number): number {
  const at = pick.series === pick.drawn.series ? pick.drawn.at : pick.ref;
  return (at[i] ?? NaN) + pick.lag;
}

/**
 * The hover rows at reference index `i` (plan #58 §4.3). Line: every shown series whose nearest
 * sample is within half its own step; bars: one row per category; heatmap: the bucket under `yCss`
 * (pointer) or every bucket top first (keyboard). NaN values are omitted.
 */
export function hoverRows(
  pick: PickModel,
  i: number,
  source: 'pointer' | 'keyboard',
  yCss: number,
): { tMs: number; rows: HoverRow[] } {
  const tMs = pick.kind === 'bars' ? barTime(pick, i) : (pick.ref[i] ?? NaN);
  const rows: HoverRow[] = [];
  switch (pick.kind) {
    case 'line': {
      const colourOf = pick.colourOf ?? seriesColourIndex;
      pick.series.forEach((s, k) => {
        const j = nearestIndex(s.timestamps, tMs);
        if (j < 0 || Math.abs((s.timestamps[j] ?? NaN) - tMs) > halfStep(s.timestamps)) return;
        const drawn = s.values[j] ?? NaN;
        if (!Number.isFinite(drawn)) return;
        const row = { key: s.key, name: seriesName(s.labels), colourIndex: colourOf(s) };
        // A stacked series (T27-004): its own value, drawn at its top.
        const raw = pick.raw?.[k];
        rows.push(
          raw === undefined ? { ...row, value: drawn } : { ...row, value: raw[j] ?? NaN, drawn },
        );
      });
      break;
    }
    case 'bars':
      for (const s of pick.series) {
        const value = s.values[i] ?? NaN;
        if (!Number.isFinite(value)) continue;
        const name = s.labels[pick.categoryLabel] ?? seriesName(s.labels);
        rows.push({
          key: s.key,
          name,
          colourIndex: (pick.colourOf ?? seriesColourIndex)(s),
          value,
        });
      }
      break;
    case 'heatmap': {
      const { bounds, counts } = pick.heatmap;
      const nb = bounds.length;
      const row = (b: number): void => {
        const value = counts[i * nb + b] ?? NaN;
        if (!Number.isFinite(value)) return;
        const upper = bounds[b] ?? NaN;
        const name =
          upper === Infinity
            ? t('chart.bucket.gt', { bound: formatValue(bounds[b - 1] ?? NaN, pick.unit) })
            : t('chart.bucket.le', { bound: formatValue(upper, pick.unit) });
        rows.push({ key: String(b), name, colourIndex: null, value });
      };
      if (source === 'keyboard') {
        for (let b = nb - 1; b >= 0; b--) row(b);
        break;
      }
      const band = pick.scale.infBand;
      if (band !== null && yCss >= band.y0 && yCss <= band.y1) {
        row(nb - 1);
        break;
      }
      const b = pick.scale.rows.findIndex((r) => yCss >= r.y1 && yCss <= r.y0);
      if (b >= 0) row(b);
      break;
    }
    case 'barchart':
    case 'histogram':
      // No time axis: a bar chart reports `mark`, a histogram `HistInput`'s hover (ADR-0045).
      break;
  }
  return { tMs, rows };
}

/** Stub (plan #68 C2b): the hover of a layer model at a key index or pointer. */
/**
 * The hover of a drawn layer (plan #68 C2b: moved from `Canvas2DFrame`, unchanged; the source of
 * `engine/fixtures/hover.json`, which the engine's `dash-scene::hover` port must reproduce): the
 * keyboard crosshair at reference index `keyIndex` (y = the plot's top), else the pointer's
 * nearest sample (line) or bucket (bars, heatmap); null without a pick model or a hover.
 */
export function hoverAt(
  m: LayerModel,
  v: Span,
  keyIndex: number | null,
  p: { readonly x: number; readonly y: number } | null,
): HoverEvent | null {
  if (m.pick === null) return null;
  // A state timeline's hover is its segment (T21 §4.2); its keyboard is `stateInput.ts`'s.
  if (m.pick.kind === 'stateTimeline') return p === null ? null : stateHoverAt(m.pick, p);
  const { plot } = m.summary;
  // The newest bar's time can lie just past the window (#849): the crosshair stays in the plot.
  const last = m.pick.kind === 'line' ? Infinity : plot.x + plot.width;
  const xOf = (t: number): number =>
    Math.min(last, plot.x + ((t - v.lo) / (v.hi - v.lo)) * plot.width);
  const { pick } = m;
  const span = (i: number) =>
    pick.kind === 'heatmap' ? { toMs: columnEnd(pick, i), ...columnSteps(pick, i) } : {};
  if (keyIndex !== null) {
    const { tMs, rows } = hoverRows(m.pick, keyIndex, 'keyboard', plot.y);
    return { source: 'keyboard', tMs, xCss: xOf(tMs), yCss: plot.y, rows, ...span(keyIndex) };
  }
  if (p === null) return null;
  const t = v.lo + ((p.x - plot.x) / plot.width) * (v.hi - v.lo);
  const i = m.pick.kind === 'line' ? nearestIndex(m.pick.ref, t) : bucketIndex(m.pick.ref, t);
  if (i < 0) return null;
  const { tMs, rows } = hoverRows(m.pick, i, 'pointer', p.y);
  // #535: the line under the pointer is the hovered series (its row and line emphasised).
  const lane = m.pick.kind === 'line' ? nearestLine(m.pick, plot, v, p) : null;
  // T27-016 (#583): the row nearest the pointer's y, the tooltip's single row without a lane.
  const nearest = nearestOf(m.pick, rows, i, p.y);
  const inHand = rows.find((r) => r.key === (lane ?? nearest?.key));
  const pointY =
    m.pick.kind === 'line' && inHand !== undefined ? m.pick.y(inHand.drawn ?? inHand.value) : NaN;
  return {
    source: 'pointer',
    tMs,
    xCss: xOf(tMs),
    yCss: p.y,
    rows,
    ...span(i),
    ...(lane === null ? {} : { lane }),
    ...(nearest === null ? {} : { nearest: nearest.key }),
    ...(Number.isFinite(pointY) ? { pointY } : {}),
  };
}

/** The one row that the pointer at `py` is about, at index `i`; null for none. */
function nearestOf(
  pick: PickModel,
  rows: readonly HoverRow[],
  i: number,
  py: number,
): { readonly key: string } | null {
  if (pick.kind === 'line') {
    const near = nearestRow(rows, pick.y, py);
    if (near === null) return null;
    return Math.abs(pick.y(near.drawn ?? near.value) - py) <= NEAREST_PX ? near : null;
  }
  if (pick.kind === 'bars')
    return pick.series[segmentAt(pick.series, i, pick.y, py, NEAREST_PX) ?? -1] ?? null;
  return rows[0] ?? null;
}

/**
 * The stack index of bar `col`'s segment at `py`, else of the one with the nearest edge (a tie keeps the lower);
 * null without a segment within `reach` px. The hover's and the click's.
 */
export function segmentAt(
  series: readonly { readonly values: Float64Array }[],
  col: number,
  y: (v: number) => number,
  py: number,
  reach = Infinity,
): number | null {
  let acc = 0;
  let best: { k: number; d: number } | null = null;
  for (let k = 0; k < series.length; k++) {
    const v = series[k]?.values[col] ?? 0;
    if (!(v > 0)) continue;
    const top = y(acc + v);
    const bottom = y(acc);
    acc += v;
    if (py >= top && py <= bottom) return k;
    const d = Math.min(Math.abs(py - top), Math.abs(py - bottom));
    if (best === null || d < best.d) best = { k, d };
  }
  return best === null || best.d > reach ? null : best.k;
}

/**
 * T27-016 (#583; the engine's `dash-scene::hover::nearest_row`, the same arithmetic): of the rows
 * with a finite drawn value (`drawn ?? value`, a stack's top, T27-004), the one whose y is nearest
 * `py`; on an exact tie the earlier row (rows are in draw order). `y` maps a drawn value to CSS px
 * (each axis group is held mapped onto the primary axis's scale, `scaledFrame`). The hover's
 * `nearest` and the click's point (`pickItem`). Null when no row qualifies.
 */
export function nearestRow(
  rows: readonly HoverRow[],
  y: (v: number) => number,
  py: number,
): HoverRow | null {
  let best: { row: HoverRow; d: number } | null = null;
  for (const r of rows) {
    const drawn = r.drawn ?? r.value;
    if (!Number.isFinite(drawn)) continue;
    const d = Math.abs(y(drawn) - py);
    // A value the axis cannot place (NaN y) is no nearer than any other.
    if (!Number.isFinite(d)) continue;
    if (best === null || d < best.d) best = { row: r, d };
  }
  return best === null ? null : best.row;
}

/** How near a 2D line the pointer must be for its series to be the hovered one, CSS px (#535). */
export const PICK_LINE_PX = 8;
/** How far from the pointer's y the hover's `nearest` row may be drawn, CSS px (T27-016). */
export const NEAREST_PX = 40;

/** The first index of `ts` at or after `t` (`ts.length` when none). */
function lowerBound(ts: Float64Array, t: number): number {
  let lo = 0;
  let hi = ts.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((ts[mid] ?? 0) < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The hovered series of a 2D pointer (#535; the engine's `dash-scene::hover::nearest_line`, the
 * same arithmetic in the same order): of the shown series, the one whose drawn line (its segments
 * between consecutive finite samples, and each finite sample) passes nearest `p`, within
 * `PICK_LINE_PX`; ties to the earlier series. Only the samples within `PICK_LINE_PX` of `p.x` in
 * time, and one either side, are measured. Its key; null away from every line.
 */
export function nearestLine(
  pick: Extract<PickModel, { kind: 'line' }>,
  plot: { readonly x: number; readonly width: number },
  v: Span,
  p: { readonly x: number; readonly y: number },
): string | null {
  if (!(plot.width > 0 && v.hi > v.lo)) return null;
  const tAt = (x: number): number => v.lo + ((x - plot.x) / plot.width) * (v.hi - v.lo);
  const xOf = (t: number): number => plot.x + ((t - v.lo) / (v.hi - v.lo)) * plot.width;
  const t0 = tAt(p.x - PICK_LINE_PX);
  const t1 = tAt(p.x + PICK_LINE_PX);
  let best: { key: string; d: number } | null = null;
  for (const s of pick.series) {
    const ts = s.timestamps;
    const vs = s.values;
    const n = ts.length;
    if (n === 0) continue;
    const a = Math.max(0, lowerBound(ts, t0) - 1);
    const b = Math.min(n - 1, lowerBound(ts, t1));
    const at = (k: number): readonly [number, number] | null => {
      const tk = ts[k] ?? NaN;
      const vk = vs[k] ?? NaN;
      return Number.isFinite(tk) && Number.isFinite(vk) ? [xOf(tk), pick.y(vk)] : null;
    };
    for (let k = a; k <= b; k++) {
      const pa = at(k);
      if (pa === null) continue;
      // The segment to the next finite sample, else the sample alone (a zero-length segment).
      const [xa, ya] = pa;
      const [xb, yb] = (k < b ? at(k + 1) : null) ?? pa;
      const ex = xb - xa;
      const ey = yb - ya;
      const l2 = ex * ex + ey * ey;
      let u = l2 > 0 ? ((p.x - xa) * ex + (p.y - ya) * ey) / l2 : 0;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      const dx = p.x - (xa + ex * u);
      const dy = p.y - (ya + ey * u);
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= PICK_LINE_PX && (best === null || d < best.d)) best = { key: s.key, d };
    }
  }
  return best === null ? null : best.key;
}
