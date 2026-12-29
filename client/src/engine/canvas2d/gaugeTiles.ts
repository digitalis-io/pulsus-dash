/**
 * The gauge and bullet tiles (ADR-0057, T22-032, T22-033): the rectangles of `n` tiles in a frame
 * (gauges on the stat's ⌈√n⌉ grid, bullets one per row or column, wrapping into more when they do
 * not fit), the arc's geometry, a value's angle, the band holding a value and the bands' alpha.
 * Shared by the Canvas 2D draw, the DOM tile buttons over it (`charts/StatTiles.tsx`) and the plans
 * (`vis/gauge.ts`), so a button covers its tile exactly. No CSS modules, so the e2e specs can read it.
 */
import { font, space } from '../../styles/tokens';
import { t } from '../../i18n/t';
import { formatOf } from '../../vis/fieldFormat';
import type { BargaugeSpec, BulletSpec, GaugeRange, GaugeSpec, PlotRect, ValueRange } from '../api';
import { statGrid, TILE_GAP } from './statLayout';

/** The arc's sweep (T22-032): 240°, open at the bottom. */
export const GAUGE_SWEEP = (4 * Math.PI) / 3;
/** Where the arc starts (min, lower left): 150° clockwise from +x on the canvas. */
export const GAUGE_START = (5 * Math.PI) / 6;
/** Below this side (CSS px) a gauge tile keeps its value and glyph and drops the arc (T22-032). */
export const MIN_ARC_TILE = 64;
/** The least inner radius of a drawn arc (CSS px): room for the value at its smallest size. */
export const MIN_INNER = 16;
/** The thinnest and thickest arc stroke (CSS px). */
const MIN_STROKE = 6;
const MAX_STROKE = 30;
/** The clear room between the arc's ends and the foot's text (CSS px). */
export const FOOT_GAP = 4;
/** A bullet's row (horizontal) or column (vertical) is at least this thick (CSS px). */
export const BULLET_MIN_ROW = 24;
/** The tile's inner padding. */
export const TILE_PAD = space['2'];
/** A small text line: `font.size.sm` in the UI sans. */
export const SMALL_LINE = Math.ceil(font.size.sm * font.lineHeight.tight);

/** The arc of a gauge tile: its centre, the track's centre-line radius and its stroke. */
export interface ArcGeometry {
  readonly cx: number;
  readonly cy: number;
  readonly radius: number;
  readonly stroke: number;
}

/**
 * The arc's stroke (T22-032): 10 % of the tile's smaller side (about a fifth of the arc's
 * radius), 6 to 30 px, whole px.
 */
export function arcStroke(r: PlotRect): number {
  return Math.min(MAX_STROKE, Math.max(MIN_STROKE, Math.round(0.1 * Math.min(r.width, r.height))));
}

/**
 * The arc in `r` (T22-032): centred across, with room for the min and
 * max labels (and, in a grid, the name) in the foot under its ends.
 * Null below `MIN_ARC_TILE` on either side, or when the arc's inside could not hold the value
 * (an inner radius under `MIN_INNER`).
 */
export function arcGeometry(
  r: PlotRect,
  // The foot holds the name and the bands lie on the track, so neither takes room of its own;
  // the options stay for the callers.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  o: { readonly named: boolean; readonly ring: boolean },
): ArcGeometry | null {
  if (r.width < MIN_ARC_TILE || r.height < MIN_ARC_TILE) return null;
  const stroke = arcStroke(r);
  const w = r.width - 2 * TILE_PAD;
  const h = r.height - 2 * TILE_PAD - SMALL_LINE - FOOT_GAP;
  // The arc's height is 1.5 × its outer radius: the full top, and half of it below the centre to
  // the ends (sin 30°).
  const outer = Math.max(0, Math.min(w / 2, h / 1.5));
  const radius = outer - stroke / 2;
  // The inside must hold the value: no arc when its inner radius is under `MIN_INNER`.
  if (radius <= stroke || radius - stroke / 2 < MIN_INNER) return null;
  const cy = r.y + TILE_PAD + outer + (h - 1.5 * outer) / 2;
  return { cx: r.x + r.width / 2, cy, radius, stroke };
}

/** The angle of `v` on `scale`: clamped to the arc (a value outside fills to its end); NaN at min. */
export function valueAngle(_g: ArcGeometry, scale: ValueRange, v: number): number {
  const span = scale.max - scale.min;
  const t = Number.isNaN(v) || !(span > 0) ? 0 : (v - scale.min) / span;
  return GAUGE_START + Math.min(1, Math.max(0, t)) * GAUGE_SWEEP;
}

/**
 * `cols` × `rows` cells of a `w` × `h` frame in reading order, `n` of them, with whole-pixel edges
 * and a `TILE_GAP` gap (the stat grid's rule).
 */
function cells(n: number, cols: number, rows: number, w: number, h: number): PlotRect[] {
  const edge = (i: number, count: number, extent: number): number =>
    Math.round((i * (extent + TILE_GAP)) / count);
  const out: PlotRect[] = [];
  for (let i = 0; i < n; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    const x = edge(c, cols, w);
    const y = edge(r, rows, h);
    out.push({
      x,
      y,
      width: Math.max(0, edge(c + 1, cols, w) - TILE_GAP - x),
      height: Math.max(0, edge(r + 1, rows, h) - TILE_GAP - y),
    });
  }
  return out;
}

/**
 * The rectangles of `n` bullets (T22-033): one fills the frame; horizontal bullets stack one per
 * row and vertical ones stand one per column, wrapping into as many more columns (rows) as keep
 * each at least `BULLET_MIN_ROW` thick; reading order.
 */
export function bulletGrid(
  n: number,
  w: number,
  h: number,
  orientation: BulletSpec['orientation'],
): PlotRect[] {
  if (n <= 0) return [];
  if (n === 1) return [{ x: 0, y: 0, width: w, height: h }];
  const along = orientation === 'horizontal' ? h : w;
  const fit = Math.max(1, Math.floor((along + TILE_GAP) / (BULLET_MIN_ROW + TILE_GAP)));
  const lanes = Math.ceil(n / fit);
  const per = Math.ceil(n / lanes);
  return orientation === 'horizontal' ? cells(n, lanes, per, w, h) : cells(n, per, lanes, w, h);
}

/** The tiles of a gauge (the stat grid) or a bullet (`bulletGrid`) in a `w` × `h` frame. */
export function gaugeTileRects(
  spec: GaugeSpec | BulletSpec,
  n: number,
  w: number,
  h: number,
): PlotRect[] {
  return spec.kind === 'gauge' ? statGrid(n, w, h, 'auto') : bulletGrid(n, w, h, spec.orientation);
}

/**
 * The band holding `v` (T22-023: drawn at full strength): the first band with v < its end, the
 * last for v at or past the scale's end and the first below its start; −1 for NaN or no bands.
 */
export function bandAt(bands: readonly GaugeRange[], v: number): number {
  if (bands.length === 0 || Number.isNaN(v)) return -1;
  for (let i = 0; i < bands.length; i++) {
    const b = bands[i];
    if (b !== undefined && v < b.to) return i;
  }
  return bands.length - 1;
}

/**
 * A band's alpha (T22-032, T22-033): an OK band is opaque (a surface token: the raised surface on a
 * gauge, `surface-2` on a bullet); a state band is 35 % on a gauge (100 % when it holds the value)
 * and 18 % on a bullet (30 % when it holds the value).
 */
export function bandAlpha(kind: 'gauge' | 'bullet', b: GaugeRange, current: boolean): number {
  if (b.state === 'ok') return 1;
  if (kind === 'gauge') return current ? 1 : 0.35;
  return current ? 0.3 : 0.18;
}

/**
 * `spec` as tile or row `key` draws it (#565): its unit and, where it has one, its own scale, bands and steps (T28-003).
 * One that nothing judges has no steps. `spec` itself where nothing is its own.
 */
export function tileSpec<S extends GaugeSpec | BulletSpec | BargaugeSpec>(spec: S, key: string): S {
  const own = spec.tileScale?.[key];
  const { unit } = formatOf(spec.fieldFormat, key, spec.unit);
  if (own === undefined) return unit === spec.unit ? spec : { ...spec, unit };
  const at: S & { thresholds?: unknown; direction?: unknown } = {
    ...spec,
    unit,
    scale: own.scale,
    ...(spec.kind === 'bargauge' ? {} : { ranges: own.ranges }),
    ...(spec.kind === 'bullet' && own.noTarget ? { target: null } : {}),
    ...(own.thresholds === undefined
      ? {}
      : { thresholds: own.thresholds, direction: own.direction ?? 'above' }),
  };
  if (!own.judged) {
    delete at.thresholds;
    delete at.direction;
  }
  return at;
}

/** Whether the thresholds of tile `key` are percents of limits that nobody knows: asked for, and not judged (T28-003). */
export const lacksLimits = (
  spec: Pick<GaugeSpec | BulletSpec, 'tileScale' | 'unjudged'>,
  key: string,
): boolean => {
  const own = spec.tileScale?.[key];
  return own === undefined ? spec.unjudged === true : own.noThresholds === true;
};

/** Why tile or row `key` has no state though thresholds or a target are set; null when it is judged, or none is. */
export function unjudgedText(
  spec: Pick<GaugeSpec | BulletSpec | BargaugeSpec, 'tileScale' | 'thresholds' | 'unjudged'>,
  key: string,
): string | null {
  const own = spec.tileScale?.[key];
  if (own === undefined) return spec.unjudged === true ? t('gauge.noThresholds') : null;
  if (own.judged) return null;
  const steps =
    own.noThresholds === true || spec.unjudged === true || spec.thresholds !== undefined;
  return t(steps ? 'gauge.noThresholds' : 'gauge.noTarget');
}

/** Whether any of a gauge's tiles `rects` is too small for an arc (`Arc hidden: tile too small`). */
export function arcHidden(rects: readonly PlotRect[], spec: GaugeSpec): boolean {
  const o = { named: rects.length > 1, ring: spec.bands && spec.ranges.length > 0 };
  return rects.some((r) => arcGeometry(r, o) === null);
}
