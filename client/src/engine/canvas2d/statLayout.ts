/**
 * The stat tile grid (ADR-0051, ADR-0097, T22 §5.1): the tiles' rectangles in a frame and the text a tile
 * shows. Shared by the Canvas 2D draw and the DOM tile buttons over it (`charts/StatTiles.tsx`), so
 * a button covers its tile exactly. No CSS modules, so the e2e specs can read it.
 *
 * `statLayout` steps down as the frame gets smaller: tiles with name and value, tiles with the value alone, then a wall
 * of cells, one for each series, which fits any frame. It reads the frame's size, the number of tiles and how long
 * their texts are, never what was drawn before, so a size has one layout and a resize can't flip between two.
 */
import { font, space } from '../../styles/tokens';
import { formatField, formatOf, mappedText } from '../../vis/fieldFormat';
import type { FrameData, PlotRect, StatSpec, StatTile } from '../api';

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
  return gridOf(n, columnsOf(n, orientation), w, h);
}

const columnsOf = (n: number, orientation: StatSpec['orientation']): number =>
  orientation === 'horizontal' ? n : orientation === 'vertical' ? 1 : Math.ceil(Math.sqrt(n));

/** `n` tiles in `cols` columns that fill the frame. */
function gridOf(n: number, cols: number, w: number, h: number): PlotRect[] {
  if (n <= 0) return [];
  if (n === 1) return [{ x: 0, y: 0, width: w, height: h }];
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

/** The padding of a grid tile, and of one too low or narrow for a name over its value. */
export const TILE_PAD = space['2'];
export const LOW_PAD = 3;
/** The least value size in a tile, and the height of its name's line. */
export const MIN_VALUE_PX = font.size.sm;
export const NAME_LINE = Math.ceil(font.size.sm * font.lineHeight.tight);
/** The least height of a tile with its name over its value, and with the value alone. */
const NAMED_H = 2 * TILE_PAD + NAME_LINE + MIN_VALUE_PX;
const VALUE_H = MIN_VALUE_PX + 2 * LOW_PAD;
/** The least widths: six letters of a name, and three digits after a glyph. */
const NAME_W = 40;
const VALUE_W = 36;
/** A problem's glyph before its value, with a thin space. */
const GLYPH_W = 13;
/** The room between a wall and the frame's edges: at the sides and the foot, and under the panel's header. */
const WALL_PAD = space['2'];
const WALL_TOP = space['1'];

export interface StatLayout {
  /** `tiles`: cards with room for a value; `wall`: a cell of colour for each series. */
  readonly step: 'tiles' | 'wall';
  /** What is drawn, in reading order. */
  readonly rects: readonly PlotRect[];
  /** What answers the pointer: the same, but in a wall with half of the gap around it, so none is dead. */
  readonly hits: readonly PlotRect[];
}

/** About how wide `text` is in the bold UI sans at `MIN_VALUE_PX`: the DOM has no canvas to measure it with. */
function textWidth(text: string): number {
  let w = 0;
  for (const c of text)
    w += /[.,:;'|!il ]/.test(c) ? 0.31 : /[mwMW%@…—]/.test(c) ? 0.92 : /[a-z]/.test(c) ? 0.6 : 0.67;
  return w * MIN_VALUE_PX;
}

/**
 * The value of a small tile where the whole one has no room: a percentage without decimals, even where the
 * panel asks for some. "60 %" fits where "59.7 %" doesn't, and the tile's button has it in full.
 */
export function smallValueText(spec: StatSpec, key: string, v: number): string {
  const f = formatOf(spec.fieldFormat, key, spec.unit);
  const mapped = mappedText(v, f);
  if (mapped !== null) return mapped;
  if (f.unit.kind !== 'percent' && f.unit.kind !== 'percentunit') return formatField(v, f);
  const some = f.unit.kind === 'percentunit' ? v * 100 : v;
  // Some isn't none.
  return some > 0 && some < 0.5 ? '<1 %' : formatField(v, { ...f, decimals: 0 });
}

/**
 * The width that the texts of `tiles` need. Figures with a point count as four characters at the least ("9.9" as
 * "88.8"), so that a refresh moves nothing; a mapping's long text is cut, and asks for no more than a name.
 */
function needed(spec: StatSpec, tiles: readonly StatTile[]): number {
  let w = 0;
  for (const x of tiles) {
    if (spec.textMode === 'name') {
      w = Math.max(w, Math.min(NAME_W, textWidth(x.name)));
      continue;
    }
    const mapped = mappedText(x.value, formatOf(spec.fieldFormat, x.key, spec.unit)) !== null;
    const text = smallValueText(spec, x.key, x.value);
    const own = textWidth(mapped ? text : text.replace(/\d*\.\d+/, (f) => f.padEnd(4, '8')));
    // A mapping's text keeps a name's distance from the edges, in a low tile too.
    w = Math.max(w, mapped ? Math.min(NAME_W, own) + 2 * (TILE_PAD - LOW_PAD) : own);
  }
  return w;
}

/** The size of a tile where `n` stand in `cols` columns, whole px at the least. */
function tileSize(n: number, cols: number, w: number, h: number): { w: number; h: number } {
  const of = (extent: number, count: number): number =>
    Math.floor((extent + TILE_GAP) / count) - TILE_GAP;
  return { w: of(w, cols), h: of(h, Math.ceil(n / cols)) };
}

/** The least size of a step's tiles, and what its value has of them: its width at `MIN_VALUE_PX`, and what is beside it. */
interface Least {
  readonly w: number;
  readonly h: number;
  readonly text: number;
  readonly padX: number;
  readonly padY: number;
}

/** The columns with which the values are largest among those whose tiles are at least `least`; null: none. */
function bestColumns(n: number, w: number, h: number, least: Least): number | null {
  let best: number | null = null;
  let most = 0;
  for (let cols = 1; cols <= n; cols++) {
    const s = tileSize(n, cols, w, h);
    if (s.w < least.w || s.h < least.h) continue;
    const px = Math.min(
      (s.h - least.padY) / font.lineHeight.tight,
      (MIN_VALUE_PX * (s.w - least.padX)) / Math.max(1, least.text),
    );
    if (px > most) {
      most = px;
      best = cols;
    }
  }
  return best;
}

/**
 * A wall: `n` cells of one size in `w` × `h`, as large as their smaller side can be, in reading order. The gap
 * goes from 2 px to none as they get smaller, so that every series has its cell in any frame.
 */
function wall(n: number, w: number, h: number): StatLayout {
  const side = Math.min(WALL_PAD, Math.floor(w / 8));
  const foot = Math.min(WALL_PAD, Math.floor(h / 8));
  const top = Math.min(WALL_TOP, foot);
  const [inW, inH] = [Math.max(1, w - 2 * side), Math.max(1, h - top - foot)];
  let best = { cols: n, w: inW / n, h: inH, gap: 0, score: 0, area: 0 };
  // The gap that goes with the size: 2 px from 10 px on, 1 px from 3 px on.
  for (const [gap, least] of [
    [2, 10],
    [1, 3],
    [0, 0],
  ] as const) {
    for (let cols = 1; cols <= n; cols++) {
      const of = (extent: number, count: number): number => {
        const s = (extent + gap) / count - gap;
        return s >= 2 ? Math.floor(s) : s;
      };
      const [cw, ch] = [of(inW, cols), of(inH, Math.ceil(n / cols))];
      const score = Math.min(cw, ch);
      if (score > best.score || (score === best.score && cw * ch > best.area))
        best = { cols, w: cw, h: ch, gap, score, area: cw * ch };
    }
    if (best.score >= least) break;
    best = { ...best, score: 0, area: 0 };
  }
  const { cols, gap } = best;
  // What whole px leave over is shared by the two sides.
  const left = side + Math.floor((inW - (cols * (best.w + gap) - gap)) / 2);
  const rects: PlotRect[] = [];
  const hits: PlotRect[] = [];
  for (let i = 0; i < n; i++) {
    const x = left + (i % cols) * (best.w + gap);
    const y = top + Math.floor(i / cols) * (best.h + gap);
    rects.push({ x, y, width: best.w, height: best.h });
    hits.push({
      x: x - gap / 2,
      y: y - gap / 2,
      width: best.w + gap,
      height: best.h + gap,
    });
  }
  return { step: 'wall', rects, hits };
}

/**
 * Where the tiles of a stat are drawn (T22-004, ADR-0097): name over value, else the value alone, else the wall. A
 * step keeps the panel's orientation or ⌈√n⌉ columns if they have room, else takes those that make the values largest.
 *
 * In a grid with states every tile first asks for a glyph's room too, so that a problem keeps its value; whether there is
 * a problem isn't asked, so that a new one moves nothing.
 */
export function statLayout(
  spec: StatSpec,
  tiles: readonly StatTile[],
  w: number,
  h: number,
): StatLayout {
  const n = tiles.length;
  const usual = columnsOf(n, spec.orientation);
  const of = (cols: number): StatLayout => {
    const rects = gridOf(n, cols, w, h);
    return { step: 'tiles', rects, hits: rects };
  };
  if (n <= 1) return of(1);
  const own = needed(spec, tiles);
  const marked = own + (tiles.some((x) => x.state !== null) ? GLYPH_W : 0);
  const named = (text: number): Least => ({
    w: Math.max(NAME_W, Math.ceil(text)) + 2 * TILE_PAD,
    h: NAMED_H,
    text,
    padX: 2 * TILE_PAD,
    padY: 2 * TILE_PAD + NAME_LINE,
  });
  // In name mode the name is in the value's place, cut or not: never at a value's narrow distance.
  const low = (text: number): Least => ({
    w: spec.textMode === 'name' ? named(text).w : Math.max(VALUE_W, Math.ceil(text) + 2 * LOW_PAD),
    h: VALUE_H,
    text,
    padX: 2 * LOW_PAD,
    padY: 2 * LOW_PAD,
  });
  const fits = (cols: number, least: Least): boolean => {
    const s = tileSize(n, cols, w, h);
    return s.w >= least.w && s.h >= least.h;
  };
  const best = (least: Least): number | null =>
    fits(usual, least) ? usual : bestColumns(n, w, h, least);
  if (fits(usual, named(own))) return of(usual);
  // A wish for one row or column goes before the names.
  if (spec.orientation !== undefined && spec.orientation !== 'auto' && fits(usual, low(own)))
    return of(usual);
  // A frame too low for two rows of names is one row, if that has least.
  const row = h < 2 * NAMED_H + TILE_GAP && fits(n, low(marked)) ? n : null;
  const cols =
    best(named(marked)) ?? row ?? best(low(marked)) ?? best(named(own)) ?? best(low(own));
  return cols === null ? wall(n, w, h) : of(cols);
}
