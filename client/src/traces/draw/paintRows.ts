/**
 * The rows of a trace on a 2D canvas (T23-042, T23-043): at the left the name of each step under that of its caller, and how
 * long it took; at the right its bar, pale, and in full colour where it held the request, joined by a line. Only rows in
 * sight are drawn.
 */
import type { Size } from '../../charts/useBoxCanvas';
import { font } from '../../styles/tokens';
import { boxText } from '../../vis/boxText';
import { FAILED } from '../read/protocol';
import {
  answered,
  answeredWord,
  axis,
  coloursOf,
  cursor,
  fontOf,
  holds,
  MOST_SHAPES,
  round,
  stepBox,
  thinned,
  type Canvas,
  type Colours,
  type Marks,
  type Stretch,
} from './paint';
import {
  barBox,
  eachOfRun,
  failuresOf,
  rowOfStep,
  stepsOf,
  type RowsAt,
  type ShownRows,
} from './rows';
import { hueOf, namesOf, pxOf, TOP, type Scene, type Sight } from './scene';
import { took } from './took';

export interface RowMarks extends Pick<Marks, 'selected' | 'cursor' | 'answered'> {
  readonly shown: ShownRows;
  readonly at: RowsAt;
  /** The row under the pointer, -1: none. */
  readonly over: number;
  /** A number as the page writes it. */
  readonly count: (n: number) => string;
}

/** Of the shapes of a picture so many at most are bars of runs, and marks of failures in them; the path has what is left. */
const RUN_SHAPES = 1_200;
const MARK_SHAPES = 800;
/** What a step costs that is hatched or has an open end. */
const ODD = 5;
/** The mark of a failure, px. */
const MARK_W = 2;

interface Bar extends Stretch {
  /** Its step; `more`: and others that joined it. */
  readonly i: number;
  readonly more: boolean;
}

/** A level of the calls, px; deeper than this part of the names' room no step stands, its depth is told. */
const INDENT = 13;
const DEEPEST = 0.38;
const LEFT = 12;
/** The height of the word at the foot. */
const FOOT = 14;
/** A bar is at least so wide: each row has one that can be seen. */
const LEAST_W = 2;

export function paintRows(
  g: CanvasRenderingContext2D,
  { w, h }: Size,
  s: Scene,
  v: Sight,
  m: RowMarks,
): { readonly shapes: number } {
  const names = namesOf(s.facts, w);
  const c: Canvas = { g, w, h, names };
  const ink = coloursOf(s.theme);
  const from = Math.max(0, Math.floor(m.at.top / m.at.h));
  const to = Math.min(m.shown.lines.length, Math.ceil((m.at.top + h - TOP) / m.at.h));
  g.textBaseline = 'middle';
  const clipped = (x: number, y: number, draw: () => void): void => {
    g.save();
    g.beginPath();
    g.rect(x, y, w - x, h - y);
    g.clip();
    draw();
    g.restore();
  };
  let shapes = 0;
  clipped(0, TOP, () => {
    grounds(c, s, m, ink, from, to);
  });
  axis(c, v, ink);
  clipped(names, TOP, () => {
    shapes += bars(c, s, v, m, ink, from, to);
    answered(c, s, v, ink);
    shapes += baton(c, s, v, m, ink, from, to, MOST_SHAPES - MARK_SHAPES - shapes);
    shapes += failures(c, s, v, m, ink, from, to);
    chosen(c, s, v, m, ink);
  });
  clipped(names, 0, () => {
    // At the foot, once no row stands there.
    if (topOf(m, m.shown.lines.length) <= h - FOOT) answeredWord(c, s, v, m.answered, ink);
    if (m.cursor !== null) cursor(c, v, m.cursor, ink);
  });
  const { rows, sentence } = s.facts;
  const top = rows === null || sentence.t !== 'held' ? -1 : rowOfStep(rows, m.shown, sentence.by.i);
  clipped(0, TOP, () => {
    for (let r = from; r < to; r++) name(c, s, m, ink, r, r === top);
  });
  g.fillStyle = ink.hairline;
  g.fillRect(names - 1, 0, 1, h);
  return { shapes };
}

const topOf = (m: RowMarks, row: number): number => TOP + row * m.at.h - m.at.top;

/** The row that is chosen, the one under the pointer, and that of who held longest. */
function grounds(
  { g, w }: Canvas,
  s: Scene,
  m: RowMarks,
  ink: Colours,
  from: number,
  to: number,
): void {
  const { sentence, rows } = s.facts;
  const rowOf = (i: number): number => (rows === null || i < 0 ? -1 : rowOfStep(rows, m.shown, i));
  const top = sentence.t === 'held' ? sentence.by.i : -1;
  const tint = (row: number, fill: string | undefined, alpha: number): void => {
    if (row < from || row >= to || fill === undefined) return;
    g.globalAlpha = alpha;
    g.fillStyle = fill;
    g.fillRect(0, topOf(m, row), w, m.at.h);
    g.globalAlpha = 1;
  };
  const chosen = rowOf(m.selected);
  // Two tints on one row would be grey.
  if (rowOf(top) !== chosen)
    tint(rowOf(top), top < 0 ? undefined : s.colours[hueOf(s.facts, top)]?.held.fill, 0.1);
  tint(chosen, ink.accent, 0.14);
  tint(m.over, ink.text, 0.05);
}

/** Each step in its row; those of a run that is folded in one, neighbours that share a px joined. */
function bars(
  { g, w, names }: Canvas,
  s: Scene,
  v: Sight,
  m: RowMarks,
  ink: Colours,
  from: number,
  to: number,
): number {
  const { rows, held } = s.facts;
  if (rows === null) return 0;
  const { start, end, flags } = s.cols;
  const box = barBox(m.at.h);
  let shapes = 0;
  const fillOf = (i: number): string | undefined => {
    const col = s.colours[hueOf(s.facts, i)];
    return (s.waits[i] === 1 || (held[i] ?? 0) > 0 ? col?.waits : col?.works)?.fill;
  };
  const draw = (i: number, y: number, least: number, marked = true): void => {
    const x = pxOf(start[i] ?? 0, v, w, names);
    const until = Math.max(pxOf(end[i] ?? 0, v, w, names), x + least);
    if (until < names || x > w) return;
    const left = Math.max(x, names - 1);
    const col = s.colours[hueOf(s.facts, i)];
    if (col === undefined) return;
    const wide = Math.max(Math.min(until, w + 1) - left, 1);
    shapes += stepBox(
      g,
      s,
      i,
      { from: left, wide, to: until, y, h: box.h },
      fillOf(i) ?? ink.muted,
      col.held.fill,
      ink,
      false,
      marked,
    );
  };
  const found: Bar[] = [];
  for (let r = from; r < to; r++) {
    const x = rows.line[m.shown.lines[r] ?? 0] ?? 0;
    if (x >= 0) {
      draw(x, topOf(m, r) + box.y, LEAST_W);
      continue;
    }
    let taken = -Infinity;
    eachOfRun(s, rows, -1 - x, v, (i) => {
      const a = Math.max(pxOf(start[i] ?? 0, v, w, names), names - 1);
      const b = Math.max(Math.min(pxOf(end[i] ?? 0, v, w, names), w + 1), a + 1);
      if (b <= taken + 0.5 || a > w) return;
      taken = b;
      found.push({ lane: r, x: a, to: b, i, more: false });
    });
  }
  const costOf = ({ i, more }: Bar): number => (more || (flags[i] ?? 0) === 0 ? 1 : ODD);
  const join = (one: Bar, next: Bar): Bar => ({
    ...one,
    to: Math.max(one.to, next.to),
    more: true,
  });
  for (const { lane, x, to: until, i, more } of thinned(found, costOf, RUN_SHAPES, w, join)) {
    const y = topOf(m, lane) + box.y;
    if (!more) {
      draw(i, y, 1, false);
      continue;
    }
    g.fillStyle = fillOf(i) ?? ink.muted;
    g.fillRect(x, y, until - x, box.h);
    shapes++;
  }
  return shapes;
}

/** Each failure in a run, its own steps' and, while it is folded, those below them: over all else in the row, or one would hide it. */
function failures(
  { g, w, names }: Canvas,
  s: Scene,
  v: Sight,
  m: RowMarks,
  ink: Colours,
  from: number,
  to: number,
): number {
  const { rows } = s.facts;
  if (rows === null) return 0;
  const { start, end } = s.cols;
  const found: Stretch[] = [];
  for (let r = from; r < to; r++) {
    const line = m.shown.lines[r] ?? 0;
    const x = rows.line[line] ?? 0;
    if (x >= 0) continue;
    const isOpen = m.shown.open.has(-1 - x);
    const own = (rows.depth[line] ?? 0) + 1;
    const at = new Set<number>();
    for (const l of failuresOf(rows, line)) {
      if (isOpen && rows.depth[l] !== own) continue;
      const i = rows.line[l] ?? 0;
      const until = pxOf(end[i] ?? 0, v, w, names);
      const left = Math.round(Math.max(pxOf(start[i] ?? 0, v, w, names), until - MARK_W));
      if (until >= names && left <= w) at.add(left);
    }
    for (const left of [...at].sort((a, b) => a - b))
      found.push({ lane: r, x: left, to: left + MARK_W });
  }
  const box = barBox(m.at.h);
  const marks = thinned(
    found,
    () => 1,
    MARK_SHAPES,
    w,
    (one, next) => ({ ...one, to: next.to }),
  );
  g.fillStyle = ink.failing;
  for (const { lane, x } of marks) g.fillRect(x, topOf(m, lane) + box.y, MARK_W, box.h);
  return marks.length;
}

/** Who held the request, handed on from row to row. Returns how many shapes it took. */
function baton(
  c: Canvas,
  s: Scene,
  v: Sight,
  m: RowMarks,
  ink: Colours,
  from: number,
  to: number,
  room: number,
): number {
  const { g, w, h, names } = c;
  const { rows } = s.facts;
  if (rows === null) return 0;
  const box = barBox(m.at.h);
  const rowOf = (i: number): number => rowOfStep(rows, m.shown, i);
  const seen = ({ lane }: { readonly lane: number }): boolean => lane >= from && lane < to;
  const of = holds(s, v, c, 1, rowOf);

  // Hand-overs at one px are one line, from the highest row to the lowest. One between two rows out of sight isn't drawn: in a
  // long trace they would be a grey wall.
  const lines = new Map<number, [number, number]>();
  let was = -1;
  let wasSeen = false;
  for (const hold of of) {
    const { lane, x } = hold;
    const isSeen = seen(hold);
    if (lane >= 0 && was >= 0 && lane !== was && (isSeen || wasSeen)) {
      const px = Math.round(x);
      const [a, b] = lines.get(px) ?? [Infinity, -Infinity];
      lines.set(px, [Math.min(a, lane, was), Math.max(b, lane, was)]);
    }
    was = lane;
    wasSeen = isSeen;
  }
  const crowded = lines.size > CROWDED;
  g.beginPath();
  for (const [x, [a, b]] of lines) {
    const y = Math.max(TOP - 2, topOf(m, a) + m.at.h / 2);
    const until = Math.min(h + 2, topOf(m, b) + m.at.h / 2);
    if (until <= y) continue;
    g.moveTo(x + 0.5, y);
    g.lineTo(x + 0.5, until);
  }
  g.strokeStyle = ink.text;
  g.globalAlpha = crowded ? Math.max(0.08, 40 / lines.size) : 0.5;
  g.lineWidth = 1;
  g.stroke();
  g.globalAlpha = 1;
  let shapes = 1;
  // Two for each at most. Of those that join, the one that held most gives the colour.
  const boxes = thinned(
    of.filter(seen),
    () => 2,
    room,
    w,
    (one, next) => ({
      ...(next.until - next.from > one.until - one.from ? next : one),
      x: one.x,
      to: Math.max(one.to, next.to),
    }),
  );
  for (const { lane, i, x, to: until } of boxes) {
    const col = s.colours[hueOf(s.facts, i)];
    if (col === undefined) continue;
    const y = topOf(m, lane) + box.y;
    const left = Math.max(x, names - 10);
    const wide = Math.max(Math.min(until, w + 10) - left, 1);
    g.fillStyle = col.held.fill;
    round(g, left, y, wide, box.h, wide > 12 ? 3 : 1);
    g.fill();
    shapes++;
    // The end of a step that failed, not of each stretch that it held.
    const end = pxOf(s.cols.end[i] ?? 0, v, w, names);
    if (s.cols.status[i] !== FAILED || until < end - 0.5 || wide <= 4) continue;
    g.fillStyle = ink.failing;
    round(g, until - 4, y, 4, box.h, 2);
    g.fill();
    shapes++;
  }
  return shapes;
}
/** With more lines than this side by side they are faint. */
const CROWDED = 120;

/** Round the chosen step, in the row in which it stands. */
function chosen({ g, w, names }: Canvas, s: Scene, v: Sight, m: RowMarks, ink: Colours): void {
  const { rows } = s.facts;
  const i = m.selected;
  const row = rows === null || i < 0 ? -1 : rowOfStep(rows, m.shown, i);
  if (row < 0) return;
  const box = barBox(m.at.h);
  const a = Math.max(pxOf(s.cols.start[i] ?? 0, v, w, names), names - 20);
  const b = Math.min(pxOf(s.cols.end[i] ?? 0, v, w, names), w + 20);
  if (b < names - 4 || a > w + 4) return;
  g.strokeStyle = ink.accent;
  g.lineWidth = 2;
  round(g, a - 2, topOf(m, row) + box.y - 2, Math.max(b - a, LEAST_W) + 4, box.h + 4, 5);
  g.stroke();
}

const CHEVRON = 3.5;

/** The name of a row, under that of its caller, with how long it took. */
function name(c: Canvas, s: Scene, m: RowMarks, ink: Colours, row: number, strong: boolean): void {
  const { g, names } = c;
  const { cols, facts } = s;
  const { rows } = facts;
  if (rows === null) return;
  const line = m.shown.lines[row] ?? 0;
  const x = rows.line[line] ?? 0;
  const run = x < 0 ? -1 - x : -1;
  const i = run < 0 ? x : (stepsOf(rows, run)[0] ?? 0);
  const depth = rows.depth[line] ?? 0;
  const top = topOf(m, row);
  const y = top + m.at.h / 2 + 0.5;
  const most = Math.floor((names * DEEPEST) / INDENT);
  const level = Math.min(depth, most);
  // A hairline below each caller leads down to what it called.
  g.fillStyle = ink.hairline;
  for (let k = 0; k < level; k++) g.fillRect(LEFT + k * INDENT + 4, top, 1, m.at.h);

  let at = LEFT + level * INDENT;
  const hue = s.colours[hueOf(facts, i)]?.held.fill ?? ink.muted;
  g.fillStyle = hue;
  if (run < 0) {
    round(g, at, y - 4.5, 9, 9, 3);
    g.fill();
  } else {
    const open = m.shown.open.has(run);
    const [mx, r] = [at + 4.5, CHEVRON];
    g.beginPath();
    if (open) {
      g.moveTo(mx - r, y - r / 2);
      g.lineTo(mx, y + r / 2);
      g.lineTo(mx + r, y - r / 2);
    } else {
      g.moveTo(mx - r / 2, y - r);
      g.lineTo(mx + r / 2, y);
      g.lineTo(mx - r / 2, y + r);
    }
    g.strokeStyle = hue;
    g.lineWidth = 2;
    g.stroke();
  }
  at += 16;

  const held = run < 0 ? (facts.held[i] ?? 0) : (rows.runHeld[run] ?? 0);
  // Who never held it stands back, where that is known.
  const text = held > 0 || facts.path === null ? ink.text : ink.muted;
  const long = run < 0 ? (cols.end[i] ?? 0) - (cols.start[i] ?? 0) : (rows.runTook[run] ?? 0);
  let end = names - 12;
  const small = `450 12px ${font.family.ui}`;
  g.font = small;
  g.textAlign = 'right';
  g.fillStyle = text;
  const word = took(long);
  g.fillText(word, end, y);
  end -= g.measureText(word).width + 8;
  const own = run < 0 ? 0 : (rows.runFailed[run] ?? 0);
  if (run < 0 ? cols.status[i] === FAILED : failuresOf(rows, line).length > 0) {
    g.strokeStyle = ink.failing;
    g.fillStyle = ink.failing;
    // The number is of its own steps; the cross alone: only steps below them failed.
    if (own > 0) {
      const n = m.count(own);
      g.fillText(n, end, y);
      end -= g.measureText(n).width + 3;
    }
    g.lineWidth = 1.75;
    g.beginPath();
    g.moveTo(end - 7, y - 3.5);
    g.lineTo(end, y + 3.5);
    g.moveTo(end, y - 3.5);
    g.lineTo(end - 7, y + 3.5);
    g.stroke();
    end -= 15;
  }
  g.textAlign = 'left';
  if (depth > most) {
    // It stands no deeper than there is room for.
    const n = m.count(depth);
    g.font = fontOf(11, 450);
    g.fillStyle = ink.muted;
    g.fillText(n, at, y);
    at += g.measureText(n).width + 6;
  }
  const said = `${run < 0 ? '' : `${m.count(stepsOf(rows, run).length)} × `}${nameOf(s, i)}`;
  const cut = boxText(g, said, fontOf(13, strong ? 650 : 500), end - at);
  g.fillStyle = text;
  g.fillText(cut.text, at, y);
}

const nameOf = ({ cols }: Scene, i: number): string => cols.names[cols.name[i] ?? 0] ?? '';
