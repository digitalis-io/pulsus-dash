/** The picture of durations on a 2D canvas (SRF-040): a cell for each count, darker or brighter the more there are. */
import type { Size } from '../../../charts/useBoxCanvas';
import type { ThemeName } from '../../../engine/api';
import { BAR_FONT } from '../../../engine/canvas2d/layout';
import { timeTicks } from '../../../engine/canvas2d/timeTicks';
import { count } from '../../../i18n/messages.tracesFind';
import type { TraceSelected } from '../../../state/tracesParams';
import { colour, sequentialRamp } from '../../../styles/tokens';
import { hexOfOklab, oklabOf } from '../../../vis/colourBy';
import {
  countAt,
  decadesOf,
  isInside,
  rowBounds,
  type Cell,
  type DurationGrid,
} from './bucketGrid';

export const PLOT = { left: 62, right: 18, bottom: 28 } as const;
/** Above the cells: room for the words of events, where there are any. */
const TOP = { events: 32, none: 10 } as const;
/** Between two cells. */
const GAP = 1;
/** How much of its colour a cell keeps beside a selection. */
const BESIDE = 0.4;
const GRID_ALPHA = 0.12;
const GROUND_ALPHA = 0.03;

export interface GridMarks {
  readonly sel: TraceSelected | null;
  readonly cursor: Cell | null;
  /** When something of ours happened, ms. */
  readonly events: readonly number[];
  readonly timeZone: string;
}

/** Where things of a grid stand in a canvas. */
export class Place {
  readonly w: number;
  readonly h: number;
  readonly top: number;
  readonly #low: number;
  readonly #high: number;

  constructor(
    readonly g: DurationGrid,
    { w, h }: Size,
    hasEvents: boolean,
  ) {
    this.top = hasEvents ? TOP.events : TOP.none;
    this.w = Math.max(1, w - PLOT.left - PLOT.right);
    this.h = Math.max(1, h - this.top - PLOT.bottom);
    [this.#low, this.#high] = decadesOf(g);
  }

  /** Powers of ten of a ns. */
  get decades(): readonly number[] {
    return Array.from({ length: this.#high - this.#low + 1 }, (_, i) => this.#low + i);
  }

  x(ms: number): number {
    const { from, step, columns } = this.g;
    return PLOT.left + ((ms - from) / (step * columns)) * this.w;
  }

  y(ns: number): number {
    const share = (Math.log10(Math.max(1, ns)) - this.#low) / (this.#high - this.#low);
    return this.top + (1 - Math.max(0, Math.min(1, share))) * this.h;
  }

  /** The cell at a place, the nearest one beside the plot; null when there are none. */
  cellAt(x: number, y: number): Cell | null {
    const { rows, columns, low } = this.g;
    if (rows === 0) return null;
    const c = Math.floor(((x - PLOT.left) / this.w) * columns);
    const share = 1 - (y - this.top) / this.h;
    const ns = 10 ** (this.#low + share * (this.#high - this.#low));
    const r = Math.ceil(Math.log2(Math.max(1, ns))) - low;
    return { c: Math.max(0, Math.min(columns - 1, c)), r: Math.max(0, Math.min(rows - 1, r)) };
  }

  isIn(x: number, y: number): boolean {
    return x >= PLOT.left && x <= PLOT.left + this.w && y >= this.top && y <= this.top + this.h;
  }

  box(s: TraceSelected): { x: number; y: number; w: number; h: number } | null {
    const clip = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
    const [a, b] = [s.from, s.to].map((t) => clip(this.x(t), PLOT.left, PLOT.left + this.w));
    const [top, foot] = [this.y(s.max), this.y(s.min)];
    if (a === undefined || b === undefined || b - a < 0.5 || foot - top < 0.5) return null;
    return { x: a, y: top, w: b - a, h: foot - top };
  }
}

/**
 * Where the words of events stand, whose lines are at `xs` from left to right: at the left of the line, as long as there is
 * room. Null: they would cover those before, or the line is outside.
 */
export function layWords(
  xs: readonly number[],
  widths: readonly number[],
  { w }: Pick<Place, 'w'>,
): readonly ({ readonly from: number; readonly to: number } | null)[] {
  let end = -Infinity;
  return xs.map((x, i) => {
    const own = widths[i] ?? 0;
    const from = x - own < PLOT.left ? x : x - own;
    if (x < PLOT.left || x > PLOT.left + w || from <= end) return null;
    end = from + own + 4;
    return { from, to: from + own };
  });
}

const SHADES = 65;
type Shades = readonly string[];
const made = new Map<string, Shades>();

const mix = (a: string, b: string, t: number): string => {
  const [p, q] = [oklabOf(a), oklabOf(b)];
  const at = (i: 0 | 1 | 2): number => p[i] + (q[i] - p[i]) * t;
  return hexOfOklab([at(0), at(1), at(2)]);
};

/** The colours of the counts, from few to most; `beside`: of cells that aren't selected. */
function shadesOf(theme: ThemeName, beside: boolean): Shades {
  const key = `${theme} ${String(beside)}`;
  const known = made.get(key);
  if (known !== undefined) return known;
  // One alone is told from the ground.
  const ramp = sequentialRamp[theme];
  const first = theme === 'dark' ? 0.3 : 0.8;
  const all = Array.from({ length: SHADES }, (_, i) => {
    const k = first + (i / (SHADES - 1)) * (ramp.length - 1 - first);
    const at = Math.floor(k);
    const [a = '', b = a] = ramp.slice(at, at + 2);
    const own = mix(a, b, k - at);
    return beside ? mix(colour[theme]['surface-1'], own, BESIDE) : own;
  });
  made.set(key, all);
  return all;
}

/** The colour of a count, from one to the most: by its root, so that few can be told from none and many from most. */
export function shadeOf(theme: ThemeName, n: number, most: number, beside = false): string {
  const share = most <= 1 ? 0.5 : (Math.sqrt(n) - 1) / (Math.sqrt(most) - 1);
  return shadesOf(theme, beside)[Math.round(Math.max(0, share) * (SHADES - 1))] ?? '';
}

const UNITS = ['ns', 'µs', 'ms', 's'] as const;
/** 10^d ns: "10 ms", "100 s". */
function powerWords(d: number): string {
  const unit = Math.min(UNITS.length - 1, Math.floor(d / 3));
  return `${count(10 ** (d - 3 * unit))} ${UNITS[unit] ?? ''}`;
}

export function paintGrid(
  g: CanvasRenderingContext2D,
  size: Size,
  grid: DurationGrid,
  theme: ThemeName,
  m: GridMarks,
): void {
  const at = new Place(grid, size, m.events.length > 0);
  const c = colour[theme];
  const bottom = at.top + at.h;
  const right = PLOT.left + at.w;
  g.font = BAR_FONT;
  g.textBaseline = 'middle';

  g.globalAlpha = GROUND_ALPHA;
  g.fillStyle = c.text;
  g.fillRect(PLOT.left, at.top, at.w, at.h);
  g.globalAlpha = 1;

  const { sel } = m;
  const lit = sel === null ? null : at.box(sel);
  if (lit !== null) {
    g.fillStyle = c.selection;
    g.fillRect(lit.x, lit.y, lit.w, lit.h);
  }
  for (let r = 0; r < grid.rows; r++) {
    const [min, max] = rowBounds(grid, r);
    const [top, foot] = [at.y(max), at.y(Math.max(1, min))];
    for (let col = 0; col < grid.columns; col++) {
      const n = countAt(grid, { c: col, r });
      if (n === 0) continue;
      const x = PLOT.left + (col / grid.columns) * at.w;
      const w = at.w / grid.columns;
      const beside = sel !== null && !isInside(grid, sel, { c: col, r });
      g.fillStyle = shadeOf(theme, n, grid.most, beside);
      g.fillRect(x + GAP / 2, top + GAP / 2, Math.max(1, w - GAP), Math.max(1, foot - top - GAP));
    }
  }

  // The lines lie over the cells, faint: a row of them needn't end at a power of ten.
  const line = (x0: number, y0: number, x1: number, y1: number): void => {
    g.beginPath();
    g.moveTo(x0, y0);
    g.lineTo(x1, y1);
    g.stroke();
  };
  g.lineWidth = 1;
  g.strokeStyle = c.text;
  g.textAlign = 'right';
  for (const d of at.decades) {
    const y = Math.round(at.y(10 ** d)) + 0.5;
    g.globalAlpha = GRID_ALPHA * 1.5;
    line(PLOT.left, y, right, y);
    g.globalAlpha = 1;
    g.fillStyle = c['scene-label'];
    g.fillText(powerWords(d), PLOT.left - 7, y);
  }
  const ticks = timeTicks({
    fromMs: grid.from,
    toMs: grid.from + grid.step * grid.columns,
    widthPx: at.w,
    timeZone: m.timeZone,
    measure: (s) => g.measureText(s).width,
    minGapPx: 48,
  });
  g.textAlign = 'center';
  for (const t of ticks) {
    const x = Math.round(PLOT.left + t.x) + 0.5;
    g.globalAlpha = GRID_ALPHA;
    line(x, at.top, x, bottom);
    g.globalAlpha = 1;
    g.fillStyle = c['scene-label'];
    g.fillText(t.label, x, bottom + 16);
  }

  g.strokeStyle = c['series-2'];
  g.lineWidth = 1.5;
  for (const ms of m.events) {
    const x = at.x(ms);
    if (x >= PLOT.left && x <= right) line(x, at.top - 12, x, bottom);
  }

  const frame = (s: TraceSelected, width: number, stroke: string): void => {
    const b = at.box(s);
    if (b === null) return;
    g.strokeStyle = stroke;
    g.lineWidth = width;
    g.strokeRect(b.x, b.y, b.w, b.h);
  };
  if (sel !== null) frame(sel, 2, c.accent);
  if (m.cursor !== null && grid.rows > 0) {
    const [min, max] = rowBounds(grid, Math.min(grid.rows - 1, m.cursor.r));
    const from = grid.from + m.cursor.c * grid.step;
    frame({ from, to: from + grid.step, min, max }, 2, c.focus);
  }
}
