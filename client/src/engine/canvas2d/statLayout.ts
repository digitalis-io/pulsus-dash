/**
 * The stat tile grid (ADR-0051, ADR-0097, T22 §5.1): the tiles' rectangles in a frame and the text a tile
 * shows. Shared by the Canvas 2D draw and the DOM tile buttons over it (`charts/StatTiles.tsx`), so
 * a button covers its tile exactly. No CSS modules, so the e2e specs can read it.
 *
 * `statLayout` steps down as the frame gets smaller: tiles with name and value, tiles with the value alone, then a wall
 * of cells, one for each series, which fits any frame. It reads the frame's size, the number of tiles and the panel's
 * configuration, never the values or what was drawn before: neither a refresh nor a resize flips between two layouts.
 */
import { font, space } from '../../styles/tokens';
import { formatTick, formatValue, type Unit } from '../../i18n/format';
import { formatField, formatOf, mappedText } from '../../vis/fieldFormat';
import type { FieldFormat, FrameData, PlotRect, StatSpec, StatTile } from '../api';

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
/** The least widths: a cut name or mapped text, and three digits. */
const NAME_W = 40;
const VALUE_W = 36;
/** A problem's glyph before its text, with a thin space. */
const GLYPH_W = 13;
/** The letters that a cut name keeps at the least. */
const NAME_LETTERS = 5;
/** The room between a wall and the frame's edges: at the sides and the foot, and under the panel's header. */
const WALL_PAD = space['2'];
const WALL_TOP = space['1'];

export interface StatLayout {
  /** `tiles`: cards with room for a value; `wall`: a cell of colour for each series. */
  readonly step: 'tiles' | 'wall';
  /** The tiles have room for their names over their values. */
  readonly named: boolean;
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

const NONE: Unit = { kind: 'none' };
const isPercent = (u: Unit): boolean => u.kind === 'percent' || u.kind === 'percentunit';

/**
 * The value of a small tile where the whole one has no room: a percentage without decimals, even where the
 * panel asks for some, else three digits. "60 %" fits where "59.7 %" doesn't, and the tile's button has it in full.
 */
export function smallValueText(spec: StatSpec, key: string, v: number): string {
  const f = formatOf(spec.fieldFormat, key, spec.unit);
  const mapped = mappedText(v, f);
  if (mapped !== null) return mapped;
  if (!isPercent(f.unit)) return formatField(v, { ...f, decimals: null });
  const some = f.unit.kind === 'percentunit' ? v * 100 : v;
  // Some isn't none.
  if (some !== 0 && Math.abs(some) < 0.5) return some > 0 ? '<1 %' : '>-1 %';
  return formatField(v, { ...f, decimals: 0 });
}

/** `v` in two significant digits; none from 100 on, where they would be an exponent. */
function twoDigits(v: number, unit: Unit): readonly string[] {
  const two = formatValue(v, unit, 2);
  return /\de[+-]/.test(two) ? [] : [two];
}

/** The nanoseconds of a time unit's base: nothing is written in a smaller unit. */
const NANOS = { ns: 1, us: 1e3, ms: 1e6, s: 1e9 } as const;

/**
 * Ever shorter texts for the finite value `v` whose `smallValueText` has no room either: two digits, a prefix, a bound. A
 * value that isn't zero is never written as zero: it is "<0.01" or "<1", or ">-0.01" and ">-1".
 */
export function shorterValueTexts(spec: StatSpec, key: string, v: number): readonly string[] {
  const { unit } = formatOf(spec.fieldFormat, key, spec.unit);
  if (isPercent(unit)) {
    const some = unit.kind === 'percentunit' ? v * 100 : v;
    const prefixed =
      Math.abs(some) < 1000 ? [] : [formatValue(some, NONE), ...twoDigits(some, NONE)];
    return [smallValueText(spec, key, v).replace(' %', '%'), ...prefixed.map((x) => `${x}%`)];
  }
  const under = (text: string): string => (v > 0 ? `<${text}` : `>-${text}`);
  const size = Math.abs(v);
  if (unit.kind === 'time') {
    const one = 1 / NANOS[unit.base];
    return size < one && v !== 0 ? [under(formatValue(one, unit))] : twoDigits(v, unit);
  }
  if (size < 1 && v !== 0) {
    const two = size < 0.005 ? under(formatTick(0.01, unit, 2)) : formatTick(v, unit, 2);
    return [two, under(formatValue(1, unit))];
  }
  const prefixed = unit.kind === 'plain' ? [formatValue(v, NONE), ...twoDigits(v, NONE)] : [];
  return [...twoDigits(v, unit), ...prefixed];
}

/** The largest usual scale of a unit, after its figures. */
function scaleText(u: Unit): string {
  switch (u.kind) {
    case 'none':
      return 'k';
    case 'plain':
      return '8';
    case 'suffix':
      return `k ${u.suffix}`;
    case 'percent':
    case 'percentunit':
      return ' %';
    case 'time':
      return ' ms';
    case 'bytes':
    case 'bits': {
      const base = u.kind === 'bytes' ? 'B' : 'b';
      const iec = u.prefix === 'iec' || (u.kind === 'bytes' && u.prefix === undefined);
      return ` M${iec ? 'i' : ''}${base}${u.perSecond === true ? '/s' : ''}`;
    }
  }
}

/**
 * What a value of the format `f` is reserved room for, whatever it is now: `full` with its decimals, `short` as
 * `smallValueText` and `shorterValueTexts` write it. The rare longer value (a sign, more digits) is written shorter.
 */
export function reservedTexts(f: Pick<FieldFormat, 'unit' | 'decimals'>): {
  readonly full: string;
  readonly short: string;
} {
  const tail = scaleText(f.unit);
  const usual = `88.8${tail}`;
  const full =
    f.decimals === null
      ? usual
      : f.decimals === 0
        ? `888${tail}`
        : `88.${'8'.repeat(f.decimals)}${tail}`;
  return { full, short: isPercent(f.unit) ? '100%' : usual };
}

/** The formats of `tiles`, each once. */
export function formatsOf(spec: StatSpec, tiles: readonly StatTile[]): ReadonlySet<FieldFormat> {
  const own = spec.fieldFormat;
  const out = new Set<FieldFormat>();
  let plain = own === undefined;
  if (own !== undefined)
    for (const x of tiles) {
      const f = own[x.key];
      if (f === undefined) plain = true;
      else out.add(f);
    }
  if (plain) out.add(formatOf(undefined, '', spec.unit));
  return out;
}

/** The widths that the texts of a grid need, by its configuration alone: no value is asked, so none moves a tile. */
interface Need {
  /** With the decimals asked for, and without. */
  readonly full: number;
  readonly short: number;
  /** `short` beside a problem's glyph. */
  readonly marked: number;
}

/**
 * `Need` by the units and the mappings of the tiles' fields. The longest text of a mapping counts, up to a cut name's
 * width, with its glyph if it is a problem's, and a name's distance from the edges.
 */
function needed(spec: StatSpec, tiles: readonly StatTile[]): Need {
  const glyph = spec.states === true ? GLYPH_W : 0;
  let [full, short, marked] = [0, 0, 0];
  for (const f of formatsOf(spec, tiles)) {
    const r = reservedTexts(f);
    const least = textWidth(r.short);
    let text = f.noValue === null ? 0 : Math.min(NAME_W, textWidth(f.noValue));
    for (const m of f.mappings ?? []) {
      if (m.text === undefined) continue;
      const state = m.colour?.role === 'state' && m.colour.state !== 'ok';
      const beside = (state ? GLYPH_W : 0) + 2 * (TILE_PAD - LOW_PAD);
      text = Math.max(text, Math.min(NAME_W, textWidth(m.text)) + beside);
    }
    full = Math.max(full, textWidth(r.full), text);
    short = Math.max(short, least, text);
    marked = Math.max(marked, least + glyph, text);
  }
  return { full, short, marked };
}

/** `Need` of names in the values' place: `short` the whole name or a cut one, with a glyph's room. */
function neededNames(spec: StatSpec, tiles: readonly StatTile[]): Pick<Need, 'full' | 'short'> {
  const glyph = spec.states === true ? GLYPH_W : 0;
  let [full, short] = [0, 0];
  for (const { name } of tiles) {
    const whole = textWidth(name);
    const cut = textWidth(`${Array.from(name).slice(0, NAME_LETTERS).join('')}…`);
    full = Math.max(full, whole);
    short = Math.max(short, Math.min(whole, cut));
  }
  return { full: full + glyph, short: short + glyph };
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
  return { step: 'wall', named: false, rects, hits };
}

/**
 * Where the tiles of a stat are drawn (T22-004, ADR-0097): name over value, else the value alone, else the wall. A
 * step keeps the panel's orientation or ⌈√n⌉ columns if they have room, else takes those that make the values largest.
 *
 * It follows from the frame, the number of tiles and the panel's configuration (units, decimals, mappings, whether there can
 * be states), and in name mode from the names. No value and no state of the moment is asked, so no refresh moves a tile.
 */
export function statLayout(
  spec: StatSpec,
  tiles: readonly StatTile[],
  w: number,
  h: number,
): StatLayout {
  const n = tiles.length;
  const usual = columnsOf(n, spec.orientation);
  const fits = (cols: number, least: Pick<Least, 'w' | 'h'>): boolean => {
    const s = tileSize(n, cols, w, h);
    return s.w >= least.w && s.h >= least.h;
  };
  const best = (least: Least): number | null =>
    fits(usual, least) ? usual : bestColumns(n, w, h, least);
  const of = (cols: number | null, named: Least | null): StatLayout => {
    if (cols === null) return wall(n, w, h);
    const rects = gridOf(n, cols, w, h);
    return { step: 'tiles', named: named !== null && fits(cols, named), rects, hits: rects };
  };
  if (n <= 1) return of(1, null);
  if (spec.textMode === 'name') {
    const { full, short } = neededNames(spec, tiles);
    const padX = 2 * TILE_PAD;
    return of(
      best({ w: Math.ceil(short) + padX, h: VALUE_H, text: full, padX, padY: 2 * LOW_PAD }),
      null,
    );
  }
  const need = needed(spec, tiles);
  const named: Least = {
    w: Math.max(NAME_W, Math.ceil(need.full)) + 2 * TILE_PAD,
    h: NAMED_H,
    text: need.full,
    padX: 2 * TILE_PAD,
    padY: 2 * TILE_PAD + NAME_LINE,
  };
  const low = (text: number): Least => ({
    w: Math.max(VALUE_W, Math.ceil(text) + 2 * LOW_PAD),
    h: VALUE_H,
    text,
    padX: 2 * LOW_PAD,
    padY: 2 * LOW_PAD,
  });
  // A wish for one row or column goes before the names, and before a problem's value in full.
  const wish = spec.orientation === 'horizontal' || spec.orientation === 'vertical';
  if (fits(usual, named) || (wish && fits(usual, low(need.short)))) return of(usual, named);
  // A frame too low for two rows of names is one row, if that has room for a problem's value too.
  const row = h < 2 * NAMED_H + TILE_GAP && fits(n, low(need.marked)) ? n : null;
  return of(best(named) ?? row ?? best(low(need.marked)) ?? best(low(need.short)), named);
}
