/**
 * The log list's input (T26-062, T26-063; #379): wheel, touch and pen drags, momentum, glides and
 * a mouse selection held outside the viewport, summed into one move per animation frame. A nested
 * scroller (a long wrapped or printed line, an open tree: `[data-log-nested]`) takes an event while
 * it can scroll that way; the list takes the next one. A wheel the list cannot use is left alone,
 * so it chains to the board or the page. The loop runs only while something is pending (T26-069).
 * Main thread only: the list's position is `LogScrollHost`'s.
 */
import { useEffect, useState, type RefObject } from 'react';
import { motion } from '../styles/tokens';
import { reducedMotion } from '../theme/motion';
import {
  LATCH_MS,
  MOMENTUM_MIN,
  MOMENTUM_WINDOW_MS,
  Momentum,
  WHEEL_GLIDE_PX,
  canScroll,
  wheelPixels,
} from './viewport';

/** One loop frame: the latency proxy and #380's stall count read these. */
export interface FrameSample {
  readonly t: number;
  /** The px asked for, signed. */
  readonly input: number;
  /** The px the list moved, signed. */
  readonly moved: number;
  /** `input ≠ 0 && |moved| < |input|`: an end stopped the motion. */
  readonly clamped: boolean;
  /** `timeStamp` of each wheel event applied in this frame. */
  readonly wheelTs: readonly number[];
}

export interface LogScrollHost {
  /** Moves the list by `dy` px now (0: lays it out again); the px it moved. */
  move(dy: number): number;
  canMove(s: 1 | -1): boolean;
  viewportPx(): number;
  afterKeyNav(k: 'Home' | 'End' | 'page'): void;
}

export interface LogScroll {
  /** Glides `dy` px over `motion.fast` (in one frame under reduced motion); `after` runs when it
   *  ends, unless other input replaces it. */
  glideBy(dy: number, after?: () => void): void;
  /** Moves `dy` px in the next frame (0: one frame that lays the list out again). */
  jumpBy(dy: number): void;
  stop(): void;
}

/** The nested scroller an event's target is in, inside `viewport`. */
export function nestedOf(t: EventTarget | null, viewport: HTMLElement): HTMLElement | null {
  const el = t instanceof Element ? t.closest<HTMLElement>('[data-log-nested]') : null;
  return el !== null && el !== viewport && viewport.contains(el) ? el : null;
}

interface Drag {
  readonly id: number;
  lastY: number;
  readonly inner: HTMLElement | null;
  /** The last move's target: the nested scroller, or null for the list. */
  target: HTMLElement | null;
  /**
   * t, y pairs of the last `MOMENTUM_WINDOW_MS`, t being when the finger was there (`timeStamp`): a busy page hears of it
   * later, and of several moves at once.
   */
  readonly samples: number[];
}

/** The moves that the browser gives as the one `e`: itself where it has no others. */
function movesOf(e: PointerEvent): readonly PointerEvent[] {
  // Absent in some browsers outside a secure context.
  const all = (e as Partial<PointerEvent>).getCoalescedEvents?.call(e) ?? [];
  return all.length === 0 ? [e] : all;
}

const ease = (p: number): number => 1 - (1 - p) ** 3;
/** A selection held outside the viewport: rows a second at most, and the px that reach it. */
const SELECT_ROWS_S = 40;
const SELECT_REACH_PX = 96;
const ROW_PX = 24;

/** The input state and the frame loop of one list. */
class ScrollLoop implements LogScroll {
  private el: HTMLElement | null = null;
  private onFrame: ((s: FrameSample) => void) | undefined = undefined;
  private pending = 0;
  private wheelTs: number[] = [];
  private glide: { dist: number; applied: number; t0: number } | null = null;
  private after: (() => void) | null = null;
  private momentum: Momentum | null = null;
  private momentumTarget: HTMLElement | null = null;
  private drag: Drag | null = null;
  private dragPx = 0;
  /** A mouse selection drag's pointer y, while its button is down. */
  private select: number | null = null;
  private raf = 0;
  private lastT = 0;
  private lastMoveAt = -Infinity;
  private lastWheelAt = -Infinity;

  constructor(private readonly host: RefObject<LogScrollHost>) {}

  readonly setOnFrame = (f: ((s: FrameSample) => void) | undefined): void => {
    this.onFrame = f;
  };

  readonly glideBy = (dy: number, after?: () => void): void => {
    this.momentum = null;
    this.after = after ?? null;
    if (reducedMotion()) {
      this.glide = null;
      this.pending += dy;
    } else {
      const g = this.glide;
      const left = g === null ? 0 : g.dist - g.applied;
      this.glide = { dist: left + dy, applied: 0, t0: performance.now() };
    }
    this.kick();
  };

  readonly jumpBy = (dy: number): void => {
    this.pending += dy;
    this.kick();
  };

  readonly stop = (): void => {
    this.glide = null;
    this.after = null;
    this.momentum = null;
    this.pending = 0;
    this.dragPx = 0;
  };

  dispose(): void {
    if (this.raf !== 0) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  private kick(): void {
    if (this.raf === 0) this.raf = requestAnimationFrame(this.frame);
  }

  private selectPx(dt: number): number {
    if (this.select === null || this.el === null) return 0;
    const r = this.el.getBoundingClientRect();
    const y = this.select;
    const d = y < r.top ? y - r.top : y > r.bottom ? y - r.bottom : 0;
    if (d === 0) return 0;
    const rate = SELECT_ROWS_S * Math.min(1, Math.abs(d) / SELECT_REACH_PX);
    return Math.sign(d) * rate * ROW_PX * (dt / 1000);
  }

  private readonly frame = (): void => {
    this.raf = 0;
    const now = performance.now();
    const dt = Math.min(100, this.lastT > 0 ? now - this.lastT : 16);
    this.lastT = now;
    let input = this.pending;
    this.pending = 0;
    let glideEnded = false;
    const g = this.glide;
    if (g !== null) {
      const p = Math.min(1, Math.max(0, (now - g.t0) / motion.fast));
      const to = p >= 1 ? g.dist : g.dist * ease(p);
      input += to - g.applied;
      g.applied = to;
      if (p >= 1) {
        this.glide = null;
        glideEnded = true;
      }
    } else if (this.after !== null) {
      // A glide under reduced motion: its px were pending, applied now.
      glideEnded = true;
    }
    const m = this.momentum;
    if (m !== null) {
      const step = m.step(dt);
      const inner = this.momentumTarget;
      if (inner === null) input += step;
      else if (step !== 0) {
        inner.scrollTop += step;
        if (!canScroll(inner, step > 0 ? 1 : -1)) this.momentum = null;
      }
      if (m.done) this.momentum = null;
    }
    input += this.dragPx;
    this.dragPx = 0;
    input += this.selectPx(dt);
    // A glide's last steps can be a few 1e−9 px: no input (the position snaps them away, so they
    // would read as a frame that could not move).
    if (Math.abs(input) < 1e-6) input = 0;
    const wheelTs = this.wheelTs;
    this.wheelTs = [];
    const moved = this.host.current.move(input);
    if (moved !== 0) this.lastMoveAt = now;
    const clamped = input !== 0 && Math.abs(moved) < Math.abs(input) - 1e-6;
    if (clamped) {
      // An end stops every motion of the list (T26-066); nothing restarts it.
      if (this.glide !== null) glideEnded = true;
      this.glide = null;
      if (this.momentumTarget === null) this.momentum = null;
      this.pending = 0;
    }
    this.onFrame?.({ t: now, input, moved, clamped, wheelTs });
    if (glideEnded && this.glide === null && this.after !== null) {
      const after = this.after;
      this.after = null;
      after();
    }
    const more =
      this.glide !== null ||
      this.momentum !== null ||
      this.pending !== 0 ||
      this.selectPx(16) !== 0;
    if (more) this.kick();
    else this.lastT = 0;
  };

  private readonly onWheel = (e: WheelEvent): void => {
    // Any wheel stops momentum, the list's or a nested scroller's (T26-063), also one the list
    // leaves alone (pinch zoom, sideways).
    this.momentum = null;
    const el = this.el;
    if (el === null || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    const h = this.host.current;
    const px = wheelPixels(e, h.viewportPx());
    if (px === 0) return;
    const sign = px > 0 ? 1 : -1;
    const inner = nestedOf(e.target, el);
    // The nested scroller takes the whole event, natively, while it can scroll that way.
    if (inner !== null && canScroll(inner, sign)) return;
    const now = performance.now();
    const latched = now - this.lastMoveAt < LATCH_MS && now - this.lastWheelAt < LATCH_MS;
    this.lastWheelAt = now;
    const can = h.canMove(sign);
    if (!can && !latched) return;
    e.preventDefault();
    if (!can) return;
    this.wheelTs.push(e.timeStamp);
    if (Math.abs(px) > WHEEL_GLIDE_PX && !reducedMotion()) {
      const g = this.glide;
      const left = g === null ? 0 : g.dist - g.applied;
      this.glide = { dist: left + px, applied: 0, t0: now };
      this.after = null;
    } else this.pending += px;
    this.kick();
  };

  private readonly onSelectMove = (e: PointerEvent): void => {
    this.select = e.clientY;
    this.kick();
  };

  private readonly endSelect = (): void => {
    this.select = null;
    document.removeEventListener('pointermove', this.onSelectMove);
    document.removeEventListener('pointerup', this.endSelect);
    document.removeEventListener('pointercancel', this.endSelect);
  };

  private readonly onPointerDown = (e: PointerEvent): void => {
    const el = this.el;
    if (el === null) return;
    this.stop();
    if (e.pointerType === 'mouse') {
      // A text selection from a row, held outside the viewport, moves the list (T26-063).
      if (e.button === 0 && e.target instanceof Element && e.target.closest('[data-log-row]')) {
        this.select = e.clientY;
        document.addEventListener('pointermove', this.onSelectMove, { passive: true });
        document.addEventListener('pointerup', this.endSelect, { passive: true });
        document.addEventListener('pointercancel', this.endSelect, { passive: true });
      }
      return;
    }
    if (!e.isPrimary) return;
    // Absent in some test environments.
    const target: { setPointerCapture?: (id: number) => void } = el;
    target.setPointerCapture?.(e.pointerId);
    this.drag = {
      id: e.pointerId,
      lastY: e.clientY,
      inner: nestedOf(e.target, el),
      target: null,
      samples: [e.timeStamp, e.clientY],
    };
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    const d = this.drag;
    if (d === null || e.pointerId !== d.id) return;
    const now = e.timeStamp;
    const dy = d.lastY - e.clientY;
    d.lastY = e.clientY;
    for (const c of movesOf(e)) d.samples.push(c.timeStamp, c.clientY);
    // The window's samples and the one before it (the velocity's start).
    while (d.samples.length > 4 && (d.samples[2] ?? now) < now - MOMENTUM_WINDOW_MS) {
      d.samples.splice(0, 2);
    }
    if (dy === 0) return;
    const inner = d.inner;
    // Each move is the nested scroller's while it can scroll that way, else the list's, 1:1.
    if (inner !== null && canScroll(inner, dy > 0 ? 1 : -1)) {
      inner.scrollTop += dy;
      d.target = inner;
      return;
    }
    d.target = null;
    this.dragPx += dy;
    this.kick();
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    const d = this.drag;
    if (d === null || e.pointerId !== d.id) return;
    this.drag = null;
    const now = e.timeStamp;
    // The velocity over the last 100 ms to the lift, from the last sample before them (so moves
    // further apart than the window still count; a finger held still then lifted has none).
    const s = d.samples;
    while (s.length > 2 && (s[2] ?? now) < now - MOMENTUM_WINDOW_MS) s.splice(0, 2);
    const t0 = s[0] ?? now;
    const y0 = s[1] ?? e.clientY;
    const v = now > t0 ? (y0 - e.clientY) / (now - t0) : 0;
    if (Math.abs(v) < MOMENTUM_MIN) return;
    this.momentum = new Momentum(v);
    this.momentumTarget = d.target;
    this.lastT = 0;
    this.kick();
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    if (this.drag?.id === e.pointerId) this.drag = null;
  };

  private readonly onKey = (): void => {
    // Any key stops momentum (T26-063); the key's own move, if any, follows.
    this.momentum = null;
  };

  /** The viewport's listeners; returns their removal. */
  listen(el: HTMLElement): () => void {
    this.el = el;
    el.addEventListener('wheel', this.onWheel, { passive: false });
    el.addEventListener('pointerdown', this.onPointerDown, { passive: true });
    el.addEventListener('pointermove', this.onPointerMove, { passive: true });
    el.addEventListener('pointerup', this.onPointerUp, { passive: true });
    el.addEventListener('pointercancel', this.onPointerCancel, { passive: true });
    el.addEventListener('keydown', this.onKey, { passive: true, capture: true });
    return () => {
      el.removeEventListener('wheel', this.onWheel);
      el.removeEventListener('pointerdown', this.onPointerDown);
      el.removeEventListener('pointermove', this.onPointerMove);
      el.removeEventListener('pointerup', this.onPointerUp);
      el.removeEventListener('pointercancel', this.onPointerCancel);
      el.removeEventListener('keydown', this.onKey, { capture: true });
      this.endSelect();
      this.stop();
      this.drag = null;
      if (this.el === el) this.el = null;
    };
  }
}

export function useLogScroll(
  viewport: HTMLElement | null,
  host: RefObject<LogScrollHost>,
  o: { readonly enabled: boolean; readonly onFrame?: (s: FrameSample) => void },
): LogScroll {
  const [loop] = useState(() => new ScrollLoop(host));
  useEffect(() => {
    loop.setOnFrame(o.onFrame);
  });
  const enabled = o.enabled;
  useEffect(
    () => (viewport === null || !enabled ? undefined : loop.listen(viewport)),
    [loop, viewport, enabled],
  );
  useEffect(
    () => () => {
      loop.dispose();
    },
    [loop],
  );
  return loop;
}
