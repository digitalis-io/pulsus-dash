/**
 * The lanes of a trace on a 2D canvas (T23-042, T23-043): who held the request in full colour and joined by a line, all
 * other work pale below it, or how much of it where there is too much. At most 4,000 shapes.
 */
import type { ThemeName } from '../../engine/api';
import { colour, font } from '../../styles/tokens';
import { StateColours } from '../../theme/stateColours';
import { boxText } from '../../vis/boxText';
import type { Size } from '../../charts/useBoxCanvas';
import { FAILED, FLAG, LEVELS, SLICES, type Silhouette } from '../read/protocol';
import { MANY } from '../read/silhouette';
import { eachInSight, firstWhere } from './find';
import {
  closest,
  NAMES_W,
  pathBox,
  pxOf,
  rowsOf,
  TOP,
  trackBox,
  type Rows,
  type Scene,
  type Sight,
} from './scene';
import { moment, ticks, took } from './took';

export const MOST_SHAPES = 4_000;
/** The least that the path may have of them. */
const PATH_SHAPES = 400;
/** So finely the moment is told, of what is in sight. */
const CURSOR_STEPS = 500;

export interface LaneWords {
  readonly name: string;
  /** "held 42 ms", or that nobody waited for it. */
  readonly held: string;
  /** Beside the name where there is one line; blank: nothing. */
  readonly brief: string;
  /** A third line, where there is room. */
  readonly note: string;
}

export interface Marks {
  /** -1: none. */
  readonly selected: number;
  /** The moment, ns; null: none. */
  readonly cursor: number | null;
  readonly silhouettes: readonly Silhouette[];
  readonly words: readonly LaneWords[];
  /** Of a stretch of the path, from and to, and its step: "589 ms, usually 1.0 ms". */
  readonly tookWords: (i: number, from: number, to: number) => string;
  /** Beside the line where the first step ended. */
  readonly answered: string;
}

/** What was drawn. A step is in one of the first three. */
export interface Painted {
  readonly rows: Rows;
  /** Steps drawn one by one, and those of them that share a pixel with another. */
  readonly drawn: number;
  readonly joined: number;
  /** Lanes that are drawn as silhouettes. */
  readonly heaped: readonly number[];
  readonly shapes: number;
}

const FAMILY = font.family.ui;
export const fontOf = (px: number, weight: number): string =>
  `${String(weight)} ${String(px)}px ${FAMILY}`;

export interface Canvas {
  readonly g: CanvasRenderingContext2D;
  readonly w: number;
  readonly h: number;
  /** Where the names end. */
  readonly names: number;
}

export function round(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  g.beginPath();
  g.roundRect(x, y, w, h, Math.max(0, Math.min(r, w / 2, h / 2)));
}

/** Hatching over a box: its parent wasn't received, or it is one of many side by side. */
export function hatch(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  ink: string,
): void {
  if (w < 3) return;
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  g.beginPath();
  const gap = Math.max(5, w / 200);
  for (let a = x - h; a < x + w; a += gap) {
    g.moveTo(a, y + h);
    g.lineTo(a + h, y);
  }
  g.strokeStyle = ink;
  g.lineWidth = 1;
  g.stroke();
  g.restore();
}

export interface Colours {
  readonly text: string;
  readonly muted: string;
  readonly grid: string;
  readonly hairline: string;
  readonly accent: string;
  readonly accentFill: string;
  readonly onAccent: string;
  readonly failing: string;
  readonly ground: string;
}

export const coloursOf = (theme: ThemeName): Colours => {
  const c = colour[theme];
  return {
    text: c.text,
    muted: c['text-muted'],
    grid: c['chart-grid'],
    hairline: c.hairline,
    accent: c.accent,
    accentFill: c['accent-fill'],
    onAccent: c['text-on-accent'],
    failing: StateColours.failing.colour[theme],
    ground: c['surface-1'],
  };
};

export function paint(
  g: CanvasRenderingContext2D,
  { w, h }: Size,
  s: Scene,
  v: Sight,
  m: Marks,
): Painted {
  const c: Canvas = { g, w, h, names: NAMES_W };
  const ink = coloursOf(s.theme);
  const rows = rowsOf(s, h);
  g.textBaseline = 'middle';
  ground(c, s, rows, ink);
  axis(c, v, ink);
  g.save();
  g.beginPath();
  g.rect(NAMES_W, 0, w - NAMES_W, h);
  g.clip();
  const work = tracks(c, s, rows, v, m.silhouettes, ink);
  answered(c, s, v, ink);
  const path = baton(c, s, rows, v, m, ink, Math.max(PATH_SHAPES, MOST_SHAPES - work.shapes));
  chosen(c, s, rows, v, m.selected, ink);
  answeredWord(c, s, v, m.answered, ink);
  if (m.cursor !== null) cursor(c, v, m.cursor, ink);
  g.restore();
  names(c, s, rows, m.words, ink);
  return { rows, ...work, shapes: work.shapes + path };
}

function ground({ g, w }: Canvas, s: Scene, r: Rows, ink: Colours): void {
  r.y.forEach((y, l) => {
    const h = r.h[l] ?? 0;
    if (l % 2 === 1) {
      g.globalAlpha = 0.45;
      g.fillStyle = ink.grid;
      g.fillRect(0, y, w, h);
    }
    if (l === s.top) {
      g.globalAlpha = 0.09;
      g.fillStyle = s.colours[l]?.held.fill ?? ink.grid;
      g.fillRect(0, y, w, h);
    }
    g.globalAlpha = 1;
  });
}

export function axis({ g, w, h, names }: Canvas, v: Sight, ink: Colours): void {
  g.font = fontOf(11.5, 450);
  const { at, step } = ticks(v.from, v.to, w > 1000 ? 9 : 5);
  for (const ns of at) {
    const x = pxOf(ns, v, w, names);
    g.fillStyle = ink.grid;
    g.fillRect(Math.round(x), TOP, 1, h);
    g.fillStyle = ink.muted;
    g.textAlign = x < names + 8 ? 'left' : 'center';
    if (x < w - 20) g.fillText(moment(ns, step), x, 16);
  }
  g.textAlign = 'left';
}

export interface StepPlace {
  /** What is in sight of it, and where it ends. */
  readonly from: number;
  readonly wide: number;
  readonly to: number;
  readonly y: number;
  readonly h: number;
}

/** A step with what is odd about it: hatched, a bar where it failed, an open end. Returns how many shapes it took. */
export function stepBox(
  g: CanvasRenderingContext2D,
  s: Scene,
  i: number,
  { from, wide, to, y, h }: StepPlace,
  fill: string,
  strong: string,
  ink: Colours,
  hatched = false,
  marked = true,
): number {
  let shapes = 1;
  g.fillStyle = fill;
  g.fillRect(from, y, wide, h);
  const flags = s.cols.flags[i] ?? 0;
  if (hatched || (flags & (FLAG.orphan | FLAG.ring)) !== 0) {
    hatch(g, from, y, wide, h, strong);
    shapes++;
  }
  if (marked && s.cols.status[i] === FAILED && to - from > 3) {
    g.fillStyle = ink.failing;
    g.fillRect(to - 2.5, y, 2, h);
    shapes++;
  }
  if ((flags & FLAG.running) !== 0) {
    // Its end isn't known: it fades out.
    g.fillStyle = fill;
    for (const k of [0, 1, 2]) {
      g.globalAlpha = 0.7 - 0.25 * k;
      g.fillRect(to + 1 + 4 * k, y, 3, h);
    }
    g.globalAlpha = 1;
    shapes += 3;
  }
  return shapes;
}

/** All steps, one by one or as how many work at once. */
function tracks(
  c: Canvas,
  s: Scene,
  r: Rows,
  v: Sight,
  silhouettes: readonly Silhouette[],
  ink: Colours,
): Omit<Painted, 'rows'> {
  const { g, w } = c;
  const { cols, facts } = s;
  const heaped: number[] = [];
  const count = { drawn: 0, joined: 0, shapes: 0 };
  const seen: number[] = [];
  facts.lanes.forEach((_, l) => {
    seen.length = 0;
    eachInSight(s, l, v, (i) => seen.push(i) < MANY);
    const col = s.colours[l];
    if (col === undefined) return;
    if (seen.length >= MANY) {
      heaped.push(l);
      count.shapes += 2;
      silhouette(c, s, r, v, silhouettes, l);
      return;
    }
    // The last px of each level that is taken.
    const taken = new Map<number, number>();
    for (const i of seen) {
      const level = facts.levelOf[i] ?? 0;
      const x = pxOf(cols.start[i] ?? 0, v, w);
      const to = pxOf(cols.end[i] ?? 0, v, w);
      count.drawn++;
      if (to - x < 1 && Math.floor(x) === taken.get(level)) {
        count.joined++;
        continue;
      }
      taken.set(level, Math.floor(to));
      const { y, h } = trackBox(s, r, l, level);
      const from = Math.max(x, NAMES_W - 1);
      const wide = Math.max(Math.min(to, w + 1) - from - 0.5, 1);
      const step = s.waits[i] === 1 || (facts.held[i] ?? 0) > 0 ? col.waits : col.works;
      count.shapes += stepBox(
        g,
        s,
        i,
        { from, wide, to, y, h },
        step.fill,
        col.held.fill,
        ink,
        level === LEVELS,
      );
    }
  });
  return { ...count, heaped };
}

/** How many work, as a hill; those that wait as a line below it. */
function silhouette(
  { g, w }: Canvas,
  s: Scene,
  r: Rows,
  v: Sight,
  of: readonly Silhouette[],
  l: number,
): void {
  const col = s.colours[l];
  const pick = closest(of, v, s.cols.length);
  if (col === undefined || pick === null) return;
  const y = r.y[l] ?? 0;
  const h = r.h[l] ?? 0;
  const base = y + h - 2;
  const slice = (pick.to - pick.from) / SLICES;
  const n = Math.ceil(w - NAMES_W);
  const each = (v.to - v.from) / Math.max(1, pxOf(v.to, v, w) - NAMES_W);
  // The most of the slices under each px, so that no peak is lost.
  const at = (all: Float32Array, px: number): number => {
    const a = Math.floor((v.from + px * each - pick.from) / slice);
    const b = Math.max(a + 1, Math.floor((v.from + (px + 1) * each - pick.from) / slice));
    let most = 0;
    for (let k = Math.max(0, a); k < Math.min(SLICES, b); k++)
      most = Math.max(most, all[l * SLICES + k] ?? 0);
    return most;
  };
  const work = Float32Array.from({ length: n + 1 }, (_, px) => at(pick.work, px));
  const top = work.reduce((a, b) => Math.max(a, b), 16);
  g.fillStyle = col.works.fill;
  g.beginPath();
  g.moveTo(NAMES_W, base);
  work.forEach((k, px) => {
    g.lineTo(NAMES_W + px, base - Math.min(1, k / top) * (h - 7));
  });
  g.lineTo(NAMES_W + n, base);
  g.fill();
  g.fillStyle = col.waits.fill;
  g.beginPath();
  let from = -1;
  for (let px = 0; px <= n; px++) {
    const is = px < n && at(pick.wait, px) > 0.02;
    if (is && from < 0) from = px;
    if (is || from < 0) continue;
    g.rect(NAMES_W + from, y + h - 3, px - from, 1.5);
    from = -1;
  }
  g.fill();
}

/** What stands in a lane or a row from `x` to `to`, px. */
export interface Stretch {
  readonly lane: number;
  readonly x: number;
  to: number;
}

/**
 * `of`, those of a lane by `x`, with neighbours joined until all cost `room` at most: first those that share 2 px, then 4, and so
 * on. It ends at the latest where the canvas is one cell, `wide` px: then a lane has a few.
 */
export function thinned<T extends Stretch>(
  of: readonly T[],
  costOf: (one: T) => number,
  room: number,
  wide: number,
  join: (one: T, next: T) => T,
): readonly T[] {
  let now = of;
  const cost = (): number => now.reduce((sum, one) => sum + costOf(one), 0);
  for (let grid = 2; cost() > room && grid < 4 * wide; grid *= 2) {
    const last = new Map<number, number>();
    const out: T[] = [];
    for (const one of now) {
      const k = last.get(one.lane);
      const was = k === undefined ? undefined : out[k];
      // It begins in the cell in which the one before ended, and is shorter than a cell.
      if (
        k !== undefined &&
        was !== undefined &&
        one.to - one.x < grid &&
        Math.floor(one.x / grid) <= Math.floor(was.to / grid)
      ) {
        out[k] = join(was, one);
        continue;
      }
      last.set(one.lane, out.push(one) - 1);
    }
    now = out;
  }
  return now;
}

export interface Hold extends Stretch {
  readonly lane: number;
  /** The step that held most of it, and its stretch, ns. */
  i: number;
  from: number;
  until: number;
  readonly x: number;
  to: number;
  /** The `grid` px it ends in: what is less than that long and begins there, too, joins it. */
  readonly cell: number;
}

/** The path in sight: neighbours in a lane, or in a row (`placeOf`), that share `grid` px are one. */
export function holds(
  s: Scene,
  v: Sight,
  { w, names }: Pick<Canvas, 'w' | 'names'>,
  grid: number,
  placeOf: (i: number) => number,
): Hold[] {
  const { path } = s.facts;
  const out: Hold[] = [];
  if (path === null) return out;
  const lastOf = new Map<number, Hold>();
  const first = firstWhere(0, path.span.length, (k) => (path.to[k] ?? 0) > v.from);
  for (let k = first; k < path.span.length; k++) {
    const from = path.from[k] ?? 0;
    if (from > v.to) break;
    const until = path.to[k] ?? 0;
    const i = path.span[k] ?? 0;
    const lane = placeOf(i);
    const [x, to] = [pxOf(from, v, w, names), pxOf(until, v, w, names)];
    const last = lastOf.get(lane);
    if (last !== undefined && to - x < grid && Math.floor(x / grid) === last.cell) {
      last.to = Math.max(last.to, to);
      if (until - from > last.until - last.from) [last.i, last.from, last.until] = [i, from, until];
      continue;
    }
    const hold = { lane, i, from, until, x, to, cell: Math.floor(to / grid) };
    lastOf.set(lane, hold);
    out.push(hold);
  }
  return out;
}

/** Who held the request, handed on from lane to lane. Returns how many shapes it took. */
function baton(
  { g, w }: Canvas,
  s: Scene,
  r: Rows,
  v: Sight,
  m: Marks,
  ink: Colours,
  room: number,
): number {
  const laneOf = (i: number): number => s.facts.laneOf[i] ?? 0;
  let of = holds(s, v, { w, names: NAMES_W }, 1, laneOf);
  // Two shapes for each at most: the box, and its end where it failed. Past the width of the canvas nothing more joins.
  for (let grid = 2; of.length * 2 > room && grid < 4 * w; grid *= 2)
    of = holds(s, v, { w, names: NAMES_W }, grid, laneOf);
  // Many lines side by side would be a grey wall.
  const crowded = of.length > MANY;
  const faint = Math.min(0.16, 60 / of.length);
  const boxes = s.facts.lanes.map((_, l) => pathBox(s, r, l));
  g.beginPath();
  let was: number | null = null;
  for (const { lane, x } of of) {
    const box = boxes[lane];
    if (box === undefined) continue;
    const y = box.y + box.h / 2;
    if (was !== null && Math.abs(was - y) > 2) {
      g.moveTo(x, was);
      g.lineTo(x, y);
    }
    was = y;
  }
  g.strokeStyle = ink.text;
  g.globalAlpha = crowded ? faint : 0.6;
  g.lineWidth = crowded ? 0.8 : 1.5;
  g.stroke();
  g.globalAlpha = 1;
  let shapes = 1;
  for (const { lane, i, from, until, x, to } of of) {
    const box = boxes[lane];
    const col = s.colours[lane];
    if (box === undefined || col === undefined) continue;
    const { y, h } = box;
    const wide = Math.max(to - x, 1);
    // A long one is cut near the edges: a corner far outside costs, and a box of 10⁵ widths isn't sharp.
    const left = Math.max(x, NAMES_W - 10);
    const right = Math.min(x + wide - (wide > 4 ? 1 : 0), w + 10);
    g.fillStyle = col.held.fill;
    round(g, left, y, Math.max(right - left, 1), h, wide > 18 ? 4 : 1.5);
    g.fill();
    shapes++;
    if (s.cols.status[i] === FAILED && wide > 4) {
      g.fillStyle = ink.failing;
      round(g, x + wide - 5, y, 4, h, 2);
      g.fill();
      shapes++;
    }
    if (((s.cols.flags[i] ?? 0) & (FLAG.orphan | FLAG.ring)) !== 0)
      hatch(g, left, y, right - left, h, col.held.ink);
    const at = Math.max(x, NAMES_W) + 7;
    const space = Math.min(x + wide - 4, w) - at;
    if (space < 24 || h <= 13) continue;
    write(
      g,
      s.cols.names[s.cols.name[i] ?? 0] ?? '',
      m.tookWords(i, from, until),
      took(until - from),
      {
        at,
        y,
        h,
        space,
        ink: col.held.ink,
      },
    );
  }
  return shapes;
}

interface Room {
  readonly at: number;
  readonly y: number;
  readonly h: number;
  readonly space: number;
  readonly ink: string;
}

/** The name and how long it took, on two lines or one; the time alone where the name doesn't fit. */
function write(
  g: CanvasRenderingContext2D,
  name: string,
  long: string,
  brief: string,
  { at, y, h, space, ink }: Room,
): void {
  const [strong, plain] = [fontOf(12, 650), fontOf(12, 500)];
  const put = (text: string, face: string, dy: number, whole: boolean): boolean => {
    const cut = boxText(g, text, face, space);
    if (cut.text === '' || (whole && !cut.whole)) return false;
    g.fillStyle = ink;
    g.fillText(cut.text, at, y + h / 2 + dy);
    return true;
  };
  const fits = boxText(g, name, strong, space).whole && name !== '';
  // A long name is cut only where most of it can be read.
  if (!fits && space < 90) {
    put(brief, strong, 0.5, true);
    return;
  }
  if (h <= 34) {
    put(name, strong, 0.5, false);
    return;
  }
  put(name, strong, -8, false);
  if (!put(long, plain, 8, true)) put(brief, plain, 8, true);
}

export function answered({ g, w, h, names }: Canvas, s: Scene, v: Sight, ink: Colours): void {
  const { answeredAt } = s.facts;
  if (answeredAt >= s.cols.length || answeredAt < v.from || answeredAt > v.to) return;
  const x = Math.round(pxOf(answeredAt, v, w, names)) + 0.5;
  g.save();
  g.setLineDash([3, 3]);
  g.strokeStyle = ink.muted;
  g.lineWidth = 1;
  g.beginPath();
  g.moveTo(x, TOP);
  g.lineTo(x, h);
  g.stroke();
  g.restore();
}

/** At the foot, over whatever is drawn there. */
export function answeredWord(
  { g, w, h, names }: Canvas,
  s: Scene,
  v: Sight,
  word: string,
  ink: Colours,
): void {
  const { answeredAt } = s.facts;
  if (answeredAt >= s.cols.length || answeredAt < v.from || answeredAt > v.to) return;
  const x = Math.round(pxOf(answeredAt, v, w, names));
  g.font = fontOf(11, 500);
  const wide = Math.ceil(g.measureText(word).width);
  const left = x + wide + 12 > w ? x - wide - 11 : x + 3;
  g.fillStyle = ink.ground;
  g.fillRect(left, h - 18, wide + 8, 15);
  g.fillStyle = ink.muted;
  g.fillText(word, left + 4, h - 10);
}

function chosen({ g, w }: Canvas, s: Scene, r: Rows, v: Sight, i: number, ink: Colours): void {
  if (i < 0 || i >= s.cols.n) return;
  const lane = s.facts.laneOf[i] ?? 0;
  const holdsAny = (s.facts.held[i] ?? 0) > 0;
  const { y, h } = holdsAny ? pathBox(s, r, lane) : trackBox(s, r, lane, s.facts.levelOf[i] ?? 0);
  const a = Math.max(pxOf(s.cols.start[i] ?? 0, v, w), NAMES_W - 20);
  const b = Math.min(pxOf(s.cols.end[i] ?? 0, v, w), w + 20);
  if (b < NAMES_W - 4 || a > w + 4) return;
  g.strokeStyle = ink.accent;
  g.lineWidth = 2;
  round(g, a - 2, y - 2, Math.max(b - a, 1) + 3, h + 4, 5);
  g.stroke();
}

export function cursor({ g, w, h, names }: Canvas, v: Sight, ns: number, ink: Colours): void {
  const x = pxOf(ns, v, w, names);
  if (x < names - 40 || x > w + 40) return;
  g.fillStyle = ink.accent;
  g.fillRect(Math.round(x) - 0.5, TOP - 6, 1.5, h);
  const word = moment(ns, (v.to - v.from) / CURSOR_STEPS);
  g.font = fontOf(11.5, 600);
  const wide = g.measureText(word).width + 12;
  const at = Math.max(names + wide / 2, Math.min(w - wide / 2, x));
  g.fillStyle = ink.accentFill;
  round(g, at - wide / 2, 5, wide, 19, 4);
  g.fill();
  g.fillStyle = ink.onAccent;
  g.textAlign = 'center';
  g.fillText(word, at, 15);
  g.textAlign = 'left';
}

/** The names of the lanes, with what each held. */
function names(
  { g, h }: Canvas,
  s: Scene,
  r: Rows,
  words: readonly LaneWords[],
  ink: Colours,
): void {
  const [at, end] = [28, NAMES_W - 14];
  r.y.forEach((top, l) => {
    const word = words[l];
    const tall = r.h[l] ?? 0;
    if (word === undefined) return;
    const two = tall > 40;
    const y = top + tall / 2;
    g.fillStyle = s.colours[l]?.held.fill ?? ink.muted;
    round(g, 12, y - (two ? 13 : 5), 9, 9, 3);
    g.fill();
    const small = fontOf(12, 450);
    const brief = two ? '' : boxText(g, word.brief, small, end - at).text;
    const room = end - at - (brief === '' ? 0 : g.measureText(brief).width + 8);
    const name = boxText(g, word.name, fontOf(13, l === s.top ? 650 : 500), room);
    g.fillStyle = ink.text;
    g.fillText(name.text, at, two ? y - 8 : y);
    g.fillStyle = ink.muted;
    if (!two) {
      g.font = small;
      g.textAlign = 'right';
      g.fillText(brief, end, y);
      g.textAlign = 'left';
      return;
    }
    g.fillText(boxText(g, word.held, small, end - at).text, at, y + 9);
    if (word.note !== '' && tall > 66)
      g.fillText(boxText(g, word.note, fontOf(11.5, 450), end - at).text, at, y + 25);
  });
  g.fillStyle = ink.hairline;
  g.fillRect(NAMES_W - 1, 0, 1, h);
}
