/**
 * The stat tile grid (ADR-0051, T22 §5.1): the tiles' rectangles in a frame and the text a tile
 * shows. Shared by the Canvas 2D draw and the DOM tile buttons over it (`charts/StatTiles.tsx`), so
 * a button covers its tile exactly. No CSS modules, so the e2e specs can read it.
 */
import { space } from '../../styles/tokens';
import type { FrameData, PlotRect, StatSpec } from '../api';

/** The gap between tiles: `space-1`. */
export const TILE_GAP = space['1'];

/**
 * The rectangles of `n` tiles in a `w` × `h` frame, in reading order: `auto` lays them out in
 * ⌈√n⌉ columns, `horizontal` in one row, `vertical` in one column; one tile fills the frame. Edges
 * are whole CSS px, so neighbours never overlap and the gaps stay even.
 */
export function statGrid(
  n: number,
  w: number,
  h: number,
  orientation: StatSpec['orientation'] = 'auto',
): PlotRect[] {
  if (n <= 0) return [];
  if (n === 1) return [{ x: 0, y: 0, width: w, height: h }];
  const cols =
    orientation === 'horizontal' ? n : orientation === 'vertical' ? 1 : Math.ceil(Math.sqrt(n));
  const rows = Math.ceil(n / cols);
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
 * Whether a single tile has a trend to draw, so its value sits over it; without one the value is
 * centred in the tile. The panel's subline asks the same, to stay under the value.
 */
export function statHasTrend(graphMode: StatSpec['graphMode'], data: FrameData): boolean {
  if (graphMode === 'none') return false;
  if (data.kind === 'stats') return (data.tiles[0]?.spark ?? null) !== null;
  return data.kind === 'series' && data.series.length > 0;
}

/**
 * The text a tile shows (T22-004, T22 §6.1): `auto` is the value alone for one tile and value and
 * name in a grid; `value` in a grid also shows the name (every grid tile is named).
 */
export function statTextMode(
  m: StatSpec['textMode'],
  n: number,
): 'value' | 'valueAndName' | 'name' {
  if (m === 'name' || m === 'valueAndName') return m;
  return n > 1 ? 'valueAndName' : 'value';
}

/** Stub. */
export interface StatLayout {
  readonly step: 'tiles' | 'wall';
  readonly rects: readonly PlotRect[];
  readonly hits: readonly PlotRect[];
}
export function statLayout(
  spec: StatSpec,
  tiles: readonly unknown[],
  w: number,
  h: number,
): StatLayout {
  const rects = statGrid(tiles.length, w, h, spec.orientation);
  return { step: 'tiles', rects, hits: rects };
}
