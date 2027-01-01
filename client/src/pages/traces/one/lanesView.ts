/**
 * What the lanes of a trace do under the hand (T23-044): the view in sight, the picture of it, what a press meets, where the
 * keys lead. One for as long as the lanes stand; the component gives it what it was rendered with.
 */
import type { BoxCanvas, Size } from '../../../charts/useBoxCanvas';
import type { PanZoomControl } from '../../../charts/usePanZoom';
import { to } from '../../../i18n/messages.tracesOne';
import { eachInSight, firstWhere, stepAt, stretchAt } from '../../../traces/draw/find';
import { paint, type LaneWords, type Painted } from '../../../traces/draw/paint';
import {
  closest,
  NAMES_W,
  nsOf,
  RIGHT,
  TOP,
  type Scene,
  type Sight,
} from '../../../traces/draw/scene';
import { took } from '../../../traces/draw/took';
import { grainOf } from '../../../traces/read/path';
import { ANSWER, FAILED, SLICES, WAITED, type Silhouette } from '../../../traces/read/protocol';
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

/** In µs after the trace began, as the address has it; null: all of it. */
export type Range = { readonly from: number; readonly to: number } | null;

export interface Counts {
  /** Steps in sight that are drawn as how many work at once, and those that share a pixel. */
  readonly heaped: number;
  readonly joined: number;
}

export interface LanesTold {
  readonly scene: Scene;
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
  /** A press on a step, or beside any (-1), at a moment. */
  /** The details of a step are open. */
  readonly opened: boolean;
  readonly onPress: (i: number, ns: number) => void;
  /** The pointer is at a moment. */
  readonly onHover: (ns: number) => void;
  /** Along the path, or to the next error: the step and its moment. */
  readonly onStep: (i: number, ns: number) => void;
  readonly onOpen: () => void;
}

const sameRange = (a: Range, b: Range): boolean =>
  a === b || (a !== null && b !== null && a.from === b.from && a.to === b.to);

export class LanesView {
  private p: LanesTold | null = null;
  private box: BoxCanvas | null = null;
  private zoom: PanZoomControl | null = null;
  private thumb: HTMLElement | null = null;
  private painted: Painted | null = null;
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
  take(p: LanesTold, box: BoxCanvas, zoom: PanZoomControl, thumb: HTMLElement | null): void {
    const first = this.p === null;
    [this.p, this.box, this.zoom, this.thumb] = [p, box, zoom, thumb];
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
    const least = Math.max(1, w - NAMES_W - RIGHT) / this.length;
    return {
      w,
      h: canvas?.clientHeight ?? 0,
      pad: [TOP, RIGHT, 0, NAMES_W],
      size: [this.length, 1],
      axes: 'x',
      least,
      most: least / CLOSEST,
      edge: 'whole',
    };
  };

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

  readonly press = (x: number, y: number): void => {
    if (x > NAMES_W) this.p?.onPress(this.hit(x, y), this.nsAt(x));
  };

  readonly double = (x: number, y: number): void => {
    const i = x > NAMES_W ? this.hit(x, y) : -1;
    if (i < 0) this.zoom?.whole();
    else this.fit(i, ROOM);
  };

  /** The step at a point of the canvas, -1: none. Tells the moment, too. */
  point(x: number, y: number): number {
    if (x < NAMES_W) return -1;
    this.p?.onHover(this.nsAt(x));
    return this.hit(x, y);
  }

  /** Brings a step into sight, closer if it is thin there. */
  show(i: number): void {
    const v = this.sight();
    const [start, long] = this.extent(i);
    const middle = start + long / 2;
    if (long < (v.to - v.from) * THIN) this.fit(i, AROUND);
    else if (middle < v.from || middle > v.to) this.zoom?.whole();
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

  private nsAt(x: number): number {
    return this.within(nsOf(x, this.sight(), this.frame().w));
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
