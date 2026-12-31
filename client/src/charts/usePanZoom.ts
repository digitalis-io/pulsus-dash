/**
 * The wheel, drag, fingers and flights of a zoomable picture (`vis/panZoom.ts` has the arithmetic).
 * Everything that differs between two pictures is an option. The control knows no keys: the page
 * gives its keys and buttons to `step`, `whole` and `fly`. A press and a double-click are only told,
 * nothing moves by them.
 *
 * Touch: with both axes one finger is the page's and two move and zoom the picture; with one axis a
 * finger that goes sideways moves it too. During a drag the element has `data-dragging`.
 */
import { useLayoutEffect, useState, type RefObject } from 'react';
import { reducedMotion } from '../theme/motion';
import {
  inside,
  pan,
  rangeOf,
  unsoft,
  viewOf,
  wholeOf,
  zoomAt,
  type Frame,
  type View,
} from '../vis/panZoom';
import { onFrame } from './useBoxCanvas';

export interface PanZoomOptions {
  readonly canvas: RefObject<HTMLElement | null>;
  /** The canvas and picture as they are now. */
  readonly frame: () => Frame;
  /** `ctrl`: a wheel without Ctrl or Cmd is the page's. */
  readonly wheel: 'zoom' | 'ctrl';
  /** How many times larger for 100 units of the wheel, and for a `step`. */
  readonly wheelStep: number;
  readonly buttonStep: number;
  readonly ms: { readonly fit: number; readonly step: number };
  /** Whether a drag runs on when it is let go. */
  readonly runOut: boolean;
  /** Each new view; `moving` is false on the last one of a movement. */
  readonly onView: (v: View, moving: boolean) => void;
  readonly onPress: (x: number, y: number) => void;
  readonly onDouble: (x: number, y: number) => void;
}

export interface PanZoomControl {
  /** The view now. After another size of canvas or picture it is the one that shows the same. */
  view(): View;
  /** At once; stops a flight and a run-out. */
  set(v: View): void;
  /** Flies there, in `ms.fit` without a time; at once under reduced motion. */
  fly(v: View, ms?: number): void;
  /** Stops where it is now, or at the end if a run-out is past it. */
  stop(): void;
  /** Flies to the whole. */
  whole(): void;
  /** One `buttonStep` larger or smaller about the middle, in `ms.step`. */
  step(by: 1 | -1): void;
}

/** A press becomes a drag from here on, px. */
const DRAG_PX = 4;
/** `deltaMode` 1: a line of the wheel, px. */
const LINE_PX = 16;
/** A wheel rests when none has come for so long, ms. */
const WHEEL_REST_MS = 300;
/** Two taps no further apart than this are a double-click. */
const TAP_MS = 300;
const TAP_PX = 24;

/** The run-out. Speeds are px a ms. */
const SPEED_KEPT = 0.7;
/** Held still for so long before it is let go, it doesn't run on. */
const STILL_MS = 60;
const LONGEST_FRAME_MS = 40;
const FADE_MS = 180;
/** Past the end: how fast it goes back, and what a frame leaves of the speed. */
const BACK_MS = 60;
const PAST_KEEPS = 0.7;
/** It ends under this speed and this near the end, a part of what is in sight. */
const SLOW = 0.02;
const NEAR = 0.0005;

const eased = (t: number): number => 1 - (1 - t) ** 4;

interface Drag {
  readonly id: number;
  readonly pointer: 'mouse' | 'finger';
  /** Where it began, and the view then. */
  x: number;
  y: number;
  start: View;
  /** The view it left; another one now means that something else moved the picture. */
  left: View;
  moved: boolean;
  /** Too far for a press, be it up or down where only sideways moves. */
  strayed: boolean;
  lastX: number;
  lastY: number;
  at: number;
  speed: number;
}

interface Pinch {
  readonly start: View;
  left: View;
  readonly x: number;
  readonly y: number;
  readonly apart: number;
}

interface Tap {
  readonly x: number;
  readonly y: number;
  readonly at: number;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

const sameFrame = (a: Frame, b: Frame): boolean =>
  a === b ||
  (a.w === b.w &&
    a.h === b.h &&
    a.axes === b.axes &&
    a.size[0] === b.size[0] &&
    a.size[1] === b.size[1] &&
    a.pad.every((p, i) => p === b.pad[i]));

const near = (a: number, b: number): boolean =>
  Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
/** The scale only beside itself: with units of a ns it is tiny. */
const sameView = (a: View, b: View): boolean =>
  Math.abs(a.s - b.s) <= 1e-9 * Math.max(a.s, b.s) && near(a.px, b.px) && near(a.py, b.py);

const isSound = (v: View): boolean => v.s > 0 && Number.isFinite(v.s + v.px + v.py);

/** Whether there is a canvas and a picture to speak of. */
const isThere = (f: Frame): boolean => f.w > 0 && f.h > 0 && f.size[0] > 0 && f.size[1] > 0;

class PanZoom implements PanZoomControl {
  private el: HTMLElement | null = null;
  private off: (() => void) | null = null;
  private now: View = { s: 1, px: 0, py: 0 };
  /** The frame that `now` belongs to; null until there was one. */
  private seen: Frame | null = null;
  private cancel: (() => void) | null = null;
  /** The last view that was told was one of a movement. */
  private moving = false;
  private rest: ReturnType<typeof setTimeout> | undefined;
  private drag: Drag | null = null;
  private readonly fingers = new Map<number, Point>();
  private pinch: Pinch | null = null;
  private tap: Tap | null = null;
  private byFinger = false;

  constructor(private o: PanZoomOptions) {}

  take(o: PanZoomOptions): void {
    this.o = o;
  }

  view(): View {
    this.fitFrame();
    return this.now;
  }

  set(v: View): void {
    const f = this.fitFrame();
    if (f === null || !isSound(v)) return;
    this.halt();
    this.put(inside(v, f), false);
  }

  fly(v: View, ms = this.o.ms.fit): void {
    const f = this.fitFrame();
    if (f !== null && isSound(v)) this.flyTo(inside(v, f), f, ms, false);
  }

  stop(): void {
    this.halt();
    const f = this.fitFrame();
    if (f !== null && this.moving) this.put(inside(this.now, f), false);
  }

  whole(): void {
    const f = this.fitFrame();
    if (f !== null) this.flyTo(wholeOf(f), f, this.o.ms.fit, true);
  }

  step(by: 1 | -1): void {
    const f = this.fitFrame();
    if (f === null) return;
    const { buttonStep, ms } = this.o;
    const [top, right, bottom, left] = f.pad;
    const [x, y] = f.middle ?? [(left + f.w - right) / 2, (top + f.h - bottom) / 2];
    const to = zoomAt(this.now, by === 1 ? buttonStep : 1 / buttonStep, x, y, f);
    this.flyTo(to, f, ms.step, false);
  }

  /** The component is gone: nothing more is told. */
  leave(): void {
    this.moving = false;
    this.follow(null);
  }

  /** Listens on the element that the component has now; null lets go of it. */
  follow(el: HTMLElement | null): void {
    if (el === this.el) return;
    this.off?.();
    this.off = null;
    // The page may have no canvas to measure any more: it ends with the last frame seen.
    this.halt();
    if (this.moving && this.seen !== null) this.put(inside(this.now, this.seen), false);
    this.letGo();
    this.fingers.clear();
    this.pinch = null;
    this.el = el;
    if (el === null) return;
    el.style.touchAction = this.o.frame().axes === 'x' ? 'pan-y' : 'pan-x pan-y';
    const listening = new AbortController();
    const { signal } = listening;
    const active = { signal, passive: false };
    el.addEventListener('pointerdown', this.onDown, { signal });
    el.addEventListener('pointermove', this.onMove, { signal });
    el.addEventListener('pointerup', this.onUp, { signal });
    el.addEventListener('pointercancel', this.onCancel, { signal });
    el.addEventListener('lostpointercapture', this.onCancel, { signal });
    el.addEventListener('dblclick', this.onDoubleClick, { signal });
    el.addEventListener('wheel', this.onWheel, active);
    // Two fingers are ours: without this the browser scrolls the page with them.
    el.addEventListener('touchstart', this.onTouch, active);
    el.addEventListener('touchmove', this.onTouch, active);
    this.off = () => {
      listening.abort();
    };
  }

  private put(v: View, moving: boolean): void {
    this.now = v;
    this.moving = moving;
    this.o.onView(v, moving);
  }

  /**
   * The frame now, with the view brought over from the one before. While there is no canvas or
   * picture it is the last one; null until there was one: then nothing happens and nothing is told.
   */
  private fitFrame(): Frame | null {
    const f = this.o.frame();
    const was = this.seen;
    if (!isThere(f)) return was;
    this.seen = f;
    if (was === null) this.now = wholeOf(f);
    else if (!sameFrame(was, f)) this.now = carried(this.now, was, f);
    return f;
  }

  /** Ends a flight, a run-out and the wait for a wheel to rest. */
  private halt(): void {
    this.cancel?.();
    this.cancel = null;
    clearTimeout(this.rest);
    this.rest = undefined;
  }

  private flyTo(goal: View, f: Frame, ms: number, toWhole: boolean): void {
    this.halt();
    if (ms <= 0 || reducedMotion()) {
      this.put(goal, false);
      return;
    }
    let to = goal;
    let from = this.now;
    let frame = f;
    // Sideways the two ends of the range move evenly, else the scale and the place.
    const ends = f.axes === 'x' ? { from: rangeOf(from, f), to: rangeOf(to, f) } : null;
    const began = performance.now();
    const fly = (now: number): void => {
      const t = Math.min(1, Math.max(0, (now - began) / ms));
      const g = this.fitFrame() ?? frame;
      if (!sameFrame(frame, g)) {
        from = carried(from, frame, g);
        to = carried(to, frame, g);
        frame = g;
      }
      if (t >= 1) {
        this.halt();
        this.put(toWhole ? wholeOf(g) : ends === null ? to : viewOf(...ends.to, g), false);
        return;
      }
      this.cancel = onFrame(fly);
      const k = eased(t);
      const mid = (a: number, b: number): number => a + (b - a) * k;
      this.put(
        ends === null
          ? { s: mid(from.s, to.s), px: mid(from.px, to.px), py: mid(from.py, to.py) }
          : viewOf(mid(ends.from[0], ends.to[0]), mid(ends.from[1], ends.to[1]), g),
        true,
      );
    };
    this.cancel = onFrame(fly);
  }

  /** Let go at `speed`: it runs on a little and settles inside the whole. */
  private settle(speed: number, f: Frame): void {
    // A flight may have begun since the pointer went down.
    this.halt();
    if (reducedMotion() || (speed === 0 && sameView(inside(this.now, f), this.now))) {
      this.put(inside(this.now, f), false);
      return;
    }
    let v = speed;
    let last = performance.now();
    const run = (now: number): void => {
      const g = this.fitFrame() ?? f;
      const dt = Math.min(LONGEST_FRAME_MS, Math.max(0, now - last));
      last = now;
      const free = { ...this.now, px: this.now.px + v * dt };
      v *= Math.exp(-dt / FADE_MS);
      const end = inside(free, g);
      if (!sameView(free, end)) v *= PAST_KEEPS;
      const back = 1 - Math.exp(-dt / BACK_MS);
      const to = {
        s: free.s,
        px: free.px + (end.px - free.px) * back,
        py: free.py + (end.py - free.py) * back,
      };
      const seenPx = g.w - g.pad[1] - g.pad[3];
      const left = Math.max(Math.abs(to.px - end.px), Math.abs(to.py - end.py));
      if (Math.abs(v) <= SLOW && left <= seenPx * NEAR) {
        this.halt();
        this.put(inside(to, g), false);
        return;
      }
      this.cancel = onFrame(run);
      this.put(to, true);
    };
    this.cancel = onFrame(run);
  }

  /** An input is over that didn't throw the picture: what it stopped or left past the end comes to rest. */
  private comeToRest(f: Frame): void {
    const goesOn = this.cancel !== null || this.rest !== undefined;
    if ((this.moving && !goesOn) || !sameView(inside(this.now, f), this.now)) this.settle(0, f);
  }

  private at(e: MouseEvent): Point {
    const box = this.el?.getBoundingClientRect();
    return { x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) };
  }

  private letGo(): void {
    this.drag = null;
    delete this.el?.dataset['dragging'];
  }

  private readonly onDown = (e: PointerEvent): void => {
    const p = this.at(e);
    const f = this.fitFrame();
    this.byFinger = e.pointerType === 'touch';
    if (f === null) return;
    if (this.byFinger) {
      this.fingers.set(e.pointerId, p);
      if (this.fingers.size === 2) {
        this.halt();
        this.letGo();
        this.tap = null;
        this.startPinch(f);
      }
      if (this.fingers.size > 1) return;
    } else if (e.button !== 0) return;
    // A view that is caught past the end stays there until it is let go.
    this.halt();
    this.drag = {
      id: e.pointerId,
      pointer: this.byFinger ? 'finger' : 'mouse',
      x: p.x,
      y: p.y,
      start: unsoft(this.now, f),
      left: this.now,
      moved: false,
      strayed: false,
      lastX: p.x,
      lastY: p.y,
      at: e.timeStamp,
      speed: 0,
    };
    // The page may still scroll by a finger, which ends this drag.
    if (!this.byFinger) this.el?.setPointerCapture(e.pointerId);
  };

  private readonly onMove = (e: PointerEvent): void => {
    const f = this.fitFrame();
    if (f === null) return;
    const p = this.at(e);
    if (this.fingers.has(e.pointerId)) this.fingers.set(e.pointerId, p);
    if (this.pinch !== null) {
      this.movePinch(this.pinch, f);
      return;
    }
    const d = this.drag;
    if (d?.id !== e.pointerId) return;
    if ((e.buttons & 1) === 0 && d.pointer === 'mouse') {
      // It was let go where nobody told us.
      this.onCancel(e);
      return;
    }
    if (this.now !== d.left) {
      this.halt();
      d.start = d.left = this.now;
      d.x = d.lastX;
      d.y = d.lastY;
    }
    const dx = p.x - d.x;
    const dy = p.y - d.y;
    if (Math.max(Math.abs(dx), Math.abs(dy)) >= DRAG_PX) d.strayed = true;
    if (!d.moved) {
      const far = f.axes === 'x' ? Math.abs(dx) : Math.abs(dx) + Math.abs(dy);
      if (far < DRAG_PX) return;
      d.moved = true;
      if (this.el !== null && this.canDrag(d, f)) this.el.dataset['dragging'] = '';
    }
    if (!this.canDrag(d, f)) return;
    const dt = Math.max(1, e.timeStamp - d.at);
    d.speed = SPEED_KEPT * d.speed + ((1 - SPEED_KEPT) * (p.x - d.lastX)) / dt;
    d.lastX = p.x;
    d.lastY = p.y;
    d.at = e.timeStamp;
    d.left = pan(d.start, dx, dy, f, true);
    this.put(d.left, true);
  };

  /** One finger moves only a picture that goes sideways. */
  private canDrag(d: Drag, f: Frame): boolean {
    return d.pointer === 'mouse' || f.axes === 'x';
  }

  private readonly onUp = (e: PointerEvent): void => {
    const pinched = this.pinch !== null;
    this.fingers.delete(e.pointerId);
    const f = this.fitFrame();
    if (f === null) return;
    if (pinched) {
      this.fewerFingers(f);
      return;
    }
    const d = this.drag;
    if (d?.id !== e.pointerId) return;
    this.letGo();
    const p = this.at(e);
    if (d.moved && this.canDrag(d, f)) {
      const still = e.timeStamp - d.at >= STILL_MS;
      this.settle(this.o.runOut && !still ? d.speed : 0, f);
      return;
    }
    this.comeToRest(f);
    if (d.moved || d.strayed) return;
    this.o.onPress(p.x, p.y);
    if (d.pointer === 'finger') this.tapped(p, e.timeStamp);
  };

  /** Not every browser makes a double-click of two taps. */
  private tapped(p: Point, at: number): void {
    const t = this.tap;
    if (t !== null && at - t.at <= TAP_MS && Math.hypot(p.x - t.x, p.y - t.y) <= TAP_PX) {
      this.tap = null;
      this.o.onDouble(p.x, p.y);
    } else this.tap = { ...p, at };
  }

  private readonly onDoubleClick = (e: MouseEvent): void => {
    if (this.byFinger || e.button !== 0 || this.fitFrame() === null) return;
    const p = this.at(e);
    this.o.onDouble(p.x, p.y);
  };

  /** The page took the finger, or the pointer is gone: what was moved stays, inside the whole. */
  private readonly onCancel = (e: PointerEvent): void => {
    this.fingers.delete(e.pointerId);
    const f = this.fitFrame();
    if (f === null) return;
    if (this.pinch !== null) {
      this.fewerFingers(f);
      return;
    }
    if (this.drag?.id !== e.pointerId) return;
    this.letGo();
    const to = inside(this.now, f);
    if (!this.moving && sameView(to, this.now)) return;
    this.halt();
    this.put(to, false);
  };

  private startPinch(f: Frame): void {
    const [a, b] = [...this.fingers.values()];
    if (a === undefined || b === undefined) return;
    // Two fingers don't pull past an end: they begin inside.
    const start = inside(this.now, f);
    if (!sameView(start, this.now)) this.put(start, true);
    this.pinch = {
      start: this.now,
      left: this.now,
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      apart: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
    };
  }

  private movePinch(p: Pinch, f: Frame): void {
    const [a, b] = [...this.fingers.values()];
    if (a === undefined || b === undefined) return;
    if (this.now !== p.left) {
      this.halt();
      this.startPinch(f);
      return;
    }
    const x = (a.x + b.x) / 2;
    const y = (a.y + b.y) / 2;
    const factor = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) / p.apart;
    p.left = pan(zoomAt(p.start, factor, p.x, p.y, f), x - p.x, y - p.y, f);
    this.put(p.left, true);
  }

  /** The two that are left go on from here; one alone does nothing until it is lifted. */
  private fewerFingers(f: Frame): void {
    if (this.fingers.size > 1) {
      this.startPinch(f);
      return;
    }
    this.pinch = null;
    this.comeToRest(f);
  }

  private readonly onTouch = (e: TouchEvent): void => {
    if (e.touches.length > 1 && e.cancelable) e.preventDefault();
  };

  private readonly onWheel = (e: WheelEvent): void => {
    if (this.o.wheel === 'ctrl' && !e.ctrlKey && !e.metaKey) return;
    const f = this.fitFrame();
    if (f === null) return;
    e.preventDefault();
    const unit = e.deltaMode === 1 ? LINE_PX : e.deltaMode === 2 ? f.h : 1;
    const dx = e.deltaX * unit;
    const dy = e.deltaY * unit;
    this.halt();
    const p = this.at(e);
    const sideways = f.axes === 'x' && (e.shiftKey || Math.abs(dx) > Math.abs(dy));
    // Over the names beside the plot it zooms about the plot's edge.
    const x = f.axes === 'x' ? Math.max(f.pad[3], p.x) : p.x;
    const to = sideways
      ? pan(this.now, -(dx === 0 ? dy : dx), 0, f)
      : zoomAt(this.now, this.o.wheelStep ** (-dy / 100), x, p.y, f);
    // Set first: what hears of the view may stop or set it.
    this.rest = setTimeout(() => {
      this.rest = undefined;
      this.put(this.now, false);
    }, WHEEL_REST_MS);
    this.put(to, true);
  };
}

/**
 * `v` of the frame `a` in the frame `b`: the whole stays the whole, else the same range sideways, or
 * the same scale and middle.
 */
function carried(v: View, a: Frame, b: Frame): View {
  if (a.axes !== b.axes || sameView(v, wholeOf(a))) return wholeOf(b);
  if (b.axes === 'x') return viewOf(...rangeOf(v, a), b);
  return inside(
    { s: v.s, px: (v.px * b.size[0]) / a.size[0], py: (v.py * b.size[1]) / a.size[1] },
    b,
  );
}

/** The control of a canvas; the same object for as long as the component lives. */
export function usePanZoom(o: PanZoomOptions): PanZoomControl {
  const [control] = useState(() => new PanZoom(o));
  useLayoutEffect(() => {
    control.take(o);
    control.follow(o.canvas.current);
  });
  useLayoutEffect(
    () => () => {
      control.leave();
    },
    [control],
  );
  return control;
}
