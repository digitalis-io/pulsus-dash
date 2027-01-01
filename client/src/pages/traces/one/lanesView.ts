/**
 * What the lanes of a trace do under the hand (T23-044): the view in sight, the picture of it, what a press meets, where the
 * keys lead. One for as long as the lanes stand; the component gives it what it was rendered with.
 */
import type { BoxCanvas, Size } from '../../../charts/useBoxCanvas';
import type { PanZoomControl } from '../../../charts/usePanZoom';
import { count, to } from '../../../i18n/messages.tracesOne';
import { eachInSight, firstWhere, stepAt, stretchAt } from '../../../traces/draw/find';
import { paint, type LaneWords, type Painted } from '../../../traces/draw/paint';
import { paintRows } from '../../../traces/draw/paintRows';
import {
  allRows,
  rowAt,
  rowHeight,
  rowOfStep,
  stepsOf,
  type RowHit,
  type ShownRows,
} from '../../../traces/draw/rows';
import {
  closest,
  namesOf,
  nsOf,
  RIGHT,
  TOP,
  type Scene,
  type Sight,
} from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import { grainOf } from '../../../traces/read/path';
import {
  ANSWER,
  FAILED,
  SLICES,
  WAITED,
  type Silhouette,
  type TraceRows,
} from '../../../traces/read/protocol';
import { fitTo, rangeOf, viewOf, type Frame } from '../../../vis/panZoom';
import { isAnswer } from './words';

/** The approved feel (`docs/client/pan-zoom.md`). */
export const FEEL = {
  wheel: 'zoom',
  wheelStep: Math.exp(0.2),
  buttonStep: 2,
  ms: { fit: 300, step: 300 },
  runOut: true,
} as const;
/** The closest view is this part of the whole. */
const CLOSEST = 1e-5;
/** This much of the whole is all of it. */
const ALL = 0.999;
/** Round a step that is fitted: by a double-click, by its key. */
const ROOM = 0.15;
const KEY_ROOM = 0.1;
/** A step narrower than this part of the view is flown to when something leads there, with so many times its length around. */
const THIN = 0.02;
const AROUND = 12;
/** Stretches of the path shorter than this part of the whole are passed by the arrow keys, if there are this many. */
const SHORT = 0.002;
const CROWDED = 1000;
/** The part of the view that Shift and an arrow move by. */
const MOVE = 0.25;
/** A closer silhouette is asked for once a slice is wider than so many px. */
const COARSE = 1.2;

/** A trace of so many steps is large: who held it may stand far down. */
const LARGE = 5000;
/** What is free under the last row, and how far a press goes before it is a drag, px. */
const BELOW = 14;
const DRAG_PX = 4;

/** In µs after the trace began, as the address has it; null: all of it. */
export type Range = { readonly from: number; readonly to: number } | null;

export interface Counts {
  /** Steps in sight that are drawn as how many work at once, and those that share a pixel. */
  readonly heaped: number;
  readonly joined: number;
}

/** What the pointer is at: a step, or a run that is folded. */
export type Pointed = { readonly i: number } | { readonly run: number };

export interface LanesTold {
  readonly scene: Scene;
  /** The rows in sight and below; null: lanes. */
  readonly shown: ShownRows | null;
  readonly words: readonly LaneWords[];
  readonly silhouettes: readonly Silhouette[];
  /** The step's usual duration, ns; null: not known. */
  readonly usual: (i: number) => number | null;
  readonly selected: number;
  readonly cursor: number | null;
  /** From the address; read when the lanes begin, and when it is another one than they told. */
  readonly view: Range;
  readonly onView: (v: Range) => void;
  readonly onCounts: (c: Counts) => void;
  readonly onCloser: (from: number, to: number) => void;
  /** The details of a step are open. */
  readonly opened: boolean;
  /** A press on a step, or beside any (-1), at a moment; null: on its name. */
  readonly onPress: (i: number, ns: number | null) => void;
  /** Opens a run, or folds it. */
  readonly onFold: (run: number) => void;
  /** The keys went to a row: its step, or the first one of its run (-1: it is none). */
  readonly onRow: (i: number, run: number) => void;
  /** The pointer is at a moment. */
  readonly onHover: (ns: number) => void;
  /** Along the path, or to the next error: the step and its moment. */
  readonly onStep: (i: number, ns: number) => void;
  readonly onOpen: () => void;
}

const sameRange = (a: Range, b: Range): boolean =>
  a === b || (a !== null && b !== null && a.from === b.from && a.to === b.to);

/** The run in which a step stands: the one it is folded into, or the innermost open one; -1: none. */
function runOf(rows: TraceRows, shown: ShownRows, i: number): number {
  const line = rows.at[i] ?? -1;
  if (line < 0) return -1;
  const folded = rows.line[shown.lines[rowOfStep(rows, shown, i)] ?? 0] ?? 0;
  if (folded < 0) return -1 - folded;
  for (let l = line - 1; l >= 0; l--)
    if ((rows.line[l] ?? 0) < 0 && (rows.end[l] ?? 0) > line) return -1 - (rows.line[l] ?? 0);
  return -1;
}

export class LanesView {
  private p: LanesTold | null = null;
  private box: BoxCanvas | null = null;
  private zoom: PanZoomControl | null = null;
  private thumb: HTMLElement | null = null;
  private scroll: HTMLElement | null = null;
  private painted: Painted | null = null;
  /** The trace whose rows had their first sight; read on, it gets new ones, and stays where it is. */
  private begun: Scene['cols'] | null = null;
  /** A run was folded by the keys: the chosen step comes into sight again. */
  private follows = false;
  /** The row under the pointer. */
  private over = -1;
  private room = '';
  /** Where the names end, as the bar was told. */
  private edge = -1;
  /** A drag up or down: where it began, and how far the rows were scrolled then. */
  private pull: {
    readonly x: number;
    readonly y: number;
    readonly top: number;
    goes: boolean | null;
  } | null = null;
  private moving = false;
  /** The bar is held: a drag of it is one movement. */
  private held = false;
  private counted = '';
  /** What the address was told of it, and what it had at the last render: it comes after what was told. */
  private told: Range = null;
  private given: Range = null;
  private failures: { readonly of: Scene['cols']; readonly steps: readonly number[] } | null = null;

  /** `onWhole`: whether all is in sight. `onMoved`: the picture isn't where it was. */
  constructor(
    private readonly onWhole: (whole: boolean) => void,
    private readonly onMoved: () => void,
  ) {}

  /** After each render. */
  take(
    p: LanesTold,
    box: BoxCanvas,
    zoom: PanZoomControl,
    thumb: HTMLElement | null,
    scroll: HTMLElement | null = null,
  ): void {
    const first = this.p === null;
    [this.p, this.box, this.zoom, this.thumb, this.scroll] = [p, box, zoom, thumb, scroll];
    // The view of the address: at first, and when Back or Forward brings another one.
    const other = !sameRange(this.given, p.view);
    this.given = p.view;
    if (other && !sameRange(this.told, p.view)) {
      this.told = p.view;
      if (p.view !== null) zoom.set(viewOf(p.view.from * 1e3, p.view.to * 1e3, this.frame()));
      else if (!first) zoom.whole();
    }
    this.place();
  }

  private get length(): number {
    return this.p?.scene.cols.length ?? 1;
  }

  readonly frame = (): Frame => {
    const canvas = this.box?.ref.current;
    const w = canvas?.clientWidth ?? 0;
    const names = this.names(w);
    const least = Math.max(1, w - names - RIGHT) / this.length;
    return {
      w,
      h: canvas?.clientHeight ?? 0,
      pad: [TOP, RIGHT, 0, names],
      size: [this.length, 1],
      axes: 'x',
      least,
      most: least / CLOSEST,
      edge: 'whole',
    };
  };

  private names(w: number): number {
    return namesOf(this.p?.scene.facts ?? { rows: null }, w);
  }

  sight(): Sight {
    if (this.zoom === null) return { from: 0, to: this.length };
    const [from, to] = rangeOf(this.zoom.view(), this.frame());
    return { from, to };
  }

  readonly draw = (g: CanvasRenderingContext2D, size: Size): void => {
    const { p } = this;
    if (p === null) return;
    const { scene } = p;
    const v = this.sight();
    if (p.shown !== null) {
      this.painted = null;
      this.drawRows(g, size, p, p.shown, v);
      return;
    }
    this.begun = null;
    const painted = paint(g, size, scene, v, {
      selected: p.selected,
      cursor: p.cursor,
      silhouettes: p.silhouettes,
      words: p.words,
      // What is usual stands where it matters, in the lane of who held longest, and only beside the time of a whole step.
      tookWords: (i, from, until) => {
        const { cols, facts } = scene;
        const grain = grainOf(cols, i, i);
        const whole = from - (cols.start[i] ?? 0) < grain && (cols.end[i] ?? 0) - until < grain;
        const usual = whole && facts.laneOf[i] === scene.top ? p.usual(i) : null;
        const ns = took(until - from);
        return usual === null ? ns : to('took.usual', { ns, usual: took(usual) });
      },
      answered: to(isAnswer(scene) ? 'lanes.answered' : 'lanes.ended'),
    });
    this.painted = painted;
    if (painted.heaped.length > 0) this.askCloser(p, v, size.w);
    if (!this.moving) this.count(p, painted, v);
  };

  readonly moved = (_: unknown, moving: boolean): void => {
    this.moving = moving || this.held;
    this.onMoved();
    this.place();
    this.box?.ask();
    if (!this.moving) this.tell();
  };

  private drawRows(
    g: CanvasRenderingContext2D,
    size: Size,
    p: LanesTold,
    shown: ShownRows,
    v: Sight,
  ): void {
    const { scene } = p;
    const { rows } = scene.facts;
    if (rows === null) return;
    // The canvas may have another width than at the last render.
    this.place();
    const h = rowHeight(rows, size.h);
    // What there is to scroll: the canvas itself stays where it is.
    const room = String(Math.max(0, allRows(shown, h) - size.h));
    if (room !== this.room) {
      this.room = room;
      this.scroll?.style.setProperty('--more', room);
    }
    if (this.begun !== scene.cols) {
      this.begun = scene.cols;
      // It begins at the top; of a large one, or where a step was asked for, with who held longest, or that step, in sight.
      if (this.scroll !== null) this.scroll.scrollTop = 0;
      if (p.opened || scene.cols.n >= LARGE) this.reveal(p.selected, 0.5);
    }
    if (this.follows) this.reveal(p.selected);
    this.follows = false;
    paintRows(g, size, scene, v, {
      shown,
      at: { top: this.top, h },
      over: this.over,
      count,
      selected: p.selected,
      cursor: p.cursor,
      answered: to(isAnswer(scene) ? 'lanes.answered' : 'lanes.ended'),
    });
    if (!this.moving) this.tellCounts(p, { heaped: 0, joined: 0 });
  }

  private get top(): number {
    return this.scroll?.scrollTop ?? 0;
  }

  /** Brings the row of a step into sight: to this part of the height, or as little as is needed. */
  private reveal(i: number, part?: number): void {
    const { scroll, p } = this;
    const rows = p?.scene.facts.rows ?? null;
    if (scroll === null || p === null || p.shown === null || rows === null || i < 0) return;
    const row = rowOfStep(rows, p.shown, i);
    const height = this.frame().h;
    if (row < 0 || height === 0) return;
    const h = rowHeight(rows, height);
    const [from, to] = [row * h, (row + 1) * h - (height - TOP - BELOW)];
    const now = scroll.scrollTop;
    if (now <= from && now >= to) return;
    scroll.scrollTop =
      part === undefined ? (now > from ? from : to) : from - part * (height - TOP - BELOW);
  }

  /** The row under a point, null: none, or lanes. */
  private rowAt(x: number, y: number): RowHit | null {
    const { p } = this;
    const rows = p?.scene.facts.rows ?? null;
    if (p === null || p.shown === null || rows === null) return null;
    const { w, h } = this.frame();
    const at = { top: this.top, h: rowHeight(rows, h) };
    return rowAt(p.scene, p.shown, at, this.sight(), w, x, y);
  }

  /** The names are under the pointer: there the wheel scrolls the rows. */
  onNames(x: number): boolean {
    return this.p?.shown != null && x < this.names(this.frame().w);
  }

  readonly scrolled = (): void => {
    this.over = -1;
    this.onMoved();
    this.box?.ask();
  };

  /** The pointer goes down, and moves while it is: up or down it takes the rows with it, sideways the time; never both. */
  grab(x: number, y: number): void {
    this.pull = this.p?.shown == null ? null : { x, y, top: this.top, goes: null };
  }

  /** Whether it goes up or down: then the time stays. */
  drag(x: number, y: number): boolean {
    const { pull, scroll } = this;
    if (pull === null || scroll === null) return false;
    const [dx, dy] = [Math.abs(x - pull.x), Math.abs(y - pull.y)];
    if (pull.goes === null && Math.max(dx, dy) >= DRAG_PX) pull.goes = dy > dx;
    if (pull.goes !== true) return false;
    scroll.scrollTop = pull.top - (y - pull.y);
    return true;
  }

  letGo(): void {
    this.pull = null;
  }

  readonly press = (x: number, y: number): void => {
    const { p } = this;
    // The canvas didn't hear of a drag up or down.
    if (p === null || this.pull?.goes === true) return;
    const at = this.rowAt(x, y);
    if (x > this.names(this.frame().w)) {
      p.onPress(p.shown === null ? this.hit(x, y) : (at?.i ?? -1), this.nsAt(x));
      return;
    }
    if (at === null) return;
    if (at.run >= 0) p.onFold(at.run);
    else p.onPress(at.i, null);
  };

  readonly double = (x: number, y: number): void => {
    const at = this.rowAt(x, y);
    // Its two presses opened and folded it again.
    if (at?.onName === true && at.run >= 0) {
      this.p?.onFold(at.run);
      return;
    }
    const inPlot = x > this.names(this.frame().w);
    const i = at !== null ? at.i : inPlot && this.p?.shown === null ? this.hit(x, y) : -1;
    if (i < 0) this.zoom?.whole();
    else this.fit(i, ROOM);
  };

  /** What is at a point of the canvas. Tells the moment, too. */
  point(x: number, y: number): Pointed | null {
    const at = this.rowAt(x, y);
    const row = at?.row ?? -1;
    if (row !== this.over) {
      this.over = row;
      this.box?.ask();
    }
    if (x >= this.names(this.frame().w)) this.p?.onHover(this.nsAt(x));
    else if (at === null) return null;
    const i = at === null ? this.hit(x, y) : at.i;
    return i >= 0 ? { i } : at !== null && at.onName && at.run >= 0 ? { run: at.run } : null;
  }

  /** The pointer is gone. */
  leave(): void {
    if (this.over < 0) return;
    this.over = -1;
    this.box?.ask();
  }

  /** Brings a step into sight, closer if it is thin there. */
  show(i: number): void {
    const v = this.sight();
    const [start, long] = this.extent(i);
    const middle = start + long / 2;
    if (long < (v.to - v.from) * THIN) this.fit(i, AROUND);
    else if (middle < v.from || middle > v.to) this.zoom?.whole();
    this.reveal(i);
    this.box?.ask();
  }

  /** The bar is held; what is in sight then. */
  hold(): Sight {
    this.held = true;
    this.zoom?.stop();
    return this.sight();
  }

  moveTo(from: number, width: number): void {
    this.zoom?.set(viewOf(from, from + width, this.frame()));
  }

  drop(): void {
    this.held = false;
    this.moving = false;
    this.tell();
    this.box?.ask();
  }

  /** Whether the key was one of the lanes'. */
  key(key: string, shift: boolean): boolean {
    const { p, zoom } = this;
    if (p === null || zoom === null) return false;
    if (p.shown !== null && this.rowKey(p, p.shown, key)) return true;
    const by = key === 'ArrowRight' ? 1 : -1;
    switch (key) {
      case 'ArrowRight':
      case 'ArrowLeft':
        if (shift) {
          const v = this.sight();
          const way = by * MOVE * (v.to - v.from);
          zoom.fly(viewOf(v.from + way, v.to + way, this.frame()));
        } else this.step(p, by);
        return true;
      case 'e':
        return this.nextFailure(p);
      case 'f':
        if (p.selected >= 0) this.fit(p.selected, KEY_ROOM);
        return true;
      case '+':
      case '=':
        zoom.step(1);
        return true;
      case '-':
        zoom.step(-1);
        return true;
      case 'Home':
      case 'Escape':
        // The details of a step close first.
        if (key === 'Escape' && p.opened) return false;
        if (this.isWhole(this.sight())) return false;
        zoom.whole();
        return true;
      case 'Enter':
        p.onOpen();
        return true;
      default:
        return false;
    }
  }

  /** The keys that only rows have: to the next one, by as many as are in sight, and a run opened or folded. */
  private rowKey(p: LanesTold, shown: ShownRows, key: string): boolean {
    const { rows } = p.scene.facts;
    if (rows === null) return false;
    if (key === 'Home' && this.scroll !== null) this.scroll.scrollTop = 0;
    if (key === ' ') {
      const run = runOf(rows, shown, p.selected);
      if (run < 0) return true;
      this.follows = true;
      p.onFold(run);
      return true;
    }
    const { h } = this.frame();
    const page = Math.max(1, Math.floor((h - TOP - BELOW) / rowHeight(rows, h)) - 1);
    const by =
      key === 'ArrowDown'
        ? 1
        : key === 'ArrowUp'
          ? -1
          : key === 'PageDown'
            ? page
            : key === 'PageUp'
              ? -page
              : 0;
    if (by === 0) return false;
    const row = p.selected < 0 ? -1 : rowOfStep(rows, shown, p.selected);
    const last = shown.lines.length - 1;
    const runAt = (r: number): number => -1 - (rows.line[shown.lines[r] ?? 0] ?? 0);
    let next = Math.max(0, Math.min(last, row + by));
    // The row of an open run is only the heading of its steps.
    while (next >= 0 && shown.open.has(runAt(next))) next += Math.sign(by);
    // Nothing stands over it: then the first one below. An open run has steps, so this ends.
    if (next < 0) for (next = 0; shown.open.has(runAt(next));) next++;
    if (next === row) return true;
    const run = Math.max(-1, runAt(next));
    const i = run < 0 ? -1 - runAt(next) : (stepsOf(rows, run)[0] ?? 0);
    p.onRow(i, run);
    this.reveal(i);
    return true;
  }

  private nsAt(x: number): number {
    const { w } = this.frame();
    return this.within(nsOf(x, this.sight(), w, this.names(w)));
  }

  private within(ns: number): number {
    return Math.max(0, Math.min(this.length, ns));
  }

  private isWhole(v: Sight): boolean {
    return v.to - v.from >= this.length * ALL;
  }

  private hit(x: number, y: number): number {
    const { p, painted } = this;
    if (p === null || painted === null) return -1;
    return stepAt(p.scene, painted.rows, this.sight(), this.frame().w, x, y);
  }

  /** When a step began, and how long it took. */
  private extent(i: number): readonly [start: number, long: number] {
    const cols = this.p?.scene.cols;
    const start = cols?.start[i] ?? 0;
    return [start, (cols?.end[i] ?? 0) - start];
  }

  private fit(i: number, room: number): void {
    const [start, long] = this.extent(i);
    const around = Math.max(long * room, this.length * CLOSEST);
    const part = { x: start - around, y: 0, w: long + 2 * around, h: 1 };
    this.zoom?.fly(fitTo(part, this.frame()));
  }

  /** The thumb of the bar, and whether there is more than is in sight. */
  private place(): void {
    const v = this.sight();
    // The bar stands under the plot, whose edge the names set.
    const names = this.names(this.frame().w);
    if (this.thumb !== null && names !== this.edge) {
      this.edge = names;
      this.thumb.parentElement?.style.setProperty('--names', String(names));
    }
    const share = (ns: number): string => String(this.within(ns) / this.length);
    this.thumb?.style.setProperty('--from', share(v.from));
    this.thumb?.style.setProperty('--to', share(v.to));
    this.onWhole(this.isWhole(v));
  }

  /** The view into the address, once it rests. */
  private tell(): void {
    const v = this.sight();
    const us = (ns: number): number => Math.round(ns / 1e3);
    const from = us(Math.max(0, v.from));
    // Closer than a µs the address can't say.
    const next = this.isWhole(v) ? null : { from, to: Math.max(from + 1, us(v.to)) };
    if (sameRange(next, this.told)) return;
    this.told = next;
    this.p?.onView(next);
  }

  /** Asks for a closer silhouette, unless the one there is fine enough, or as fine as one can be. */
  private askCloser(p: LanesTold, v: Sight, w: number): void {
    const best = closest(p.silhouettes, v, this.length);
    if (best === null) return;
    const span = v.to - v.from;
    const has = best.to - best.from;
    if (has / SLICES <= (COARSE * span) / w) return;
    // As much beside the view as leaves the slices fine enough: half of it on each side, on a wide canvas less.
    const beside = Math.max(0, Math.min(0.5, ((SLICES * COARSE) / w - 1) / 2)) * span * 0.99;
    const [from, until] = [Math.max(0, v.from - beside), Math.min(this.length, v.to + beside)];
    if (until - from < has * 0.999) p.onCloser(from, until);
  }

  private count(p: LanesTold, { heaped: lanes, joined }: Painted, v: Sight): void {
    let heaped = 0;
    for (const l of lanes)
      eachInSight(p.scene, l, v, () => {
        heaped++;
        return true;
      });
    this.tellCounts(p, { heaped, joined });
  }

  private tellCounts(p: LanesTold, { heaped, joined }: Counts): void {
    const key = `${String(heaped)} ${String(joined)}`;
    if (key === this.counted) return;
    this.counted = key;
    p.onCounts({ heaped, joined });
  }

  /** To the next stretch of the path, or the one before. */
  private step(p: LanesTold, by: 1 | -1): void {
    const { facts } = p.scene;
    const { path } = facts;
    if (path === null) return;
    const ns = p.cursor ?? 0;
    const here = stretchAt(facts, ns);
    // Before the path begins or after it has ended the way leads to its first or its last stretch.
    const next = firstWhere(0, path.span.length, (k) => (path.from[k] ?? 0) > ns);
    const at = here >= 0 ? here : by > 0 ? next - 1 : next;
    const least = path.span.length > CROWDED ? this.length * SHORT : 0;
    const long = (k: number): number => (path.to[k] ?? 0) - (path.from[k] ?? 0);
    let k = at + by;
    while (path.span[k] !== undefined && long(k) < least) k += by;
    // Only short ones are left: then the next of them.
    if (path.span[k] === undefined) k = at + by;
    const i = path.span[k];
    if (i !== undefined) this.goTo(p, i, ((path.from[k] ?? 0) + (path.to[k] ?? 0)) / 2);
  }

  /** Chooses a step; if its moment is out of sight, the view goes there, as close as it is. */
  private goTo(p: LanesTold, i: number, ns: number): void {
    const v = this.sight();
    const half = (v.to - v.from) / 2;
    if (ns < v.from || ns > v.to) this.zoom?.fly(viewOf(ns - half, ns + half, this.frame()));
    this.reveal(i);
    p.onStep(i, ns);
  }

  /** To the next step at which an error began; after the last comes the first. */
  private nextFailure(p: LanesTold): boolean {
    const { cols } = p.scene;
    if (this.failures?.of !== cols) {
      const { waited } = p.scene.facts;
      const waits = new Uint8Array(cols.n);
      const steps: number[] = [];
      for (let i = cols.n - 1; i >= 0; i--) {
        if (cols.status[i] !== FAILED) continue;
        const parent = cols.parent[i] ?? -1;
        if (parent >= 0 && ((waited[i] ?? 0) & ANSWER) !== WAITED.no) waits[parent] = 1;
        if (waits[i] !== 1) steps.push(i);
      }
      this.failures = { of: cols, steps: steps.reverse() };
    }
    const { steps } = this.failures;
    const next = steps.find((i) => i > p.selected) ?? steps[0];
    if (next === undefined) return false;
    const [start, long] = this.extent(next);
    this.goTo(p, next, start + long / 2);
    return true;
  }
}
