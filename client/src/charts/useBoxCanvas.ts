/**
 * A canvas that a page draws boxes on by itself, once a frame at most however often it is asked
 * (`ask`): sized to its element and the screen's pixels, drawn anew when the component renders, its
 * size or the screen changes, or fonts arrive. `onFrame` runs a step of a motion in the browser's
 * next frame; what it asks for is drawn in the same frame, so a motion is never a frame behind.
 */
import { useLayoutEffect, useState, type RefObject } from 'react';
import { forgetWidths } from '../vis/boxText';

export interface Size {
  /** The canvas's box, CSS px. */
  readonly w: number;
  readonly h: number;
}

type Draw = (g: CanvasRenderingContext2D, size: Size) => void;

export interface BoxCanvas {
  /** Of the `<canvas>`. */
  readonly ref: RefObject<HTMLCanvasElement | null>;
  /** Draws once in the next frame. */
  readonly ask: () => void;
}

const waiting = new Set<Painter>();
let frame = 0;
let stepping = false;

function later(): void {
  if (frame === 0) frame = requestAnimationFrame(paintAll);
}

function paintAll(now: number): void {
  if (!stepping) frame = 0;
  const painters = [...waiting];
  waiting.clear();
  for (const p of painters) {
    // Asked in a step after this frame's picture was drawn: the next frame has it.
    if (p.drawnAt === now) {
      waiting.add(p);
      continue;
    }
    p.drawnAt = now;
    try {
      p.paint();
    } catch (e) {
      // One picture that fails takes no other with it.
      reportError(e);
    }
  }
  if (waiting.size > 0) later();
}

/** Runs `step` in the next frame, and then what it asked to be drawn; returns what cancels it. */
export function onFrame(step: (now: number) => void): () => void {
  const id = requestAnimationFrame((now) => {
    stepping = true;
    try {
      step(now);
      paintAll(now);
    } finally {
      stepping = false;
      if (waiting.size > 0) later();
    }
  });
  return () => {
    cancelAnimationFrame(id);
  };
}

/** Tells of a screen of other dots, which needn't come with a `resize`; returns what ends it. */
function watchDots(tell: () => void): () => void {
  let query: MediaQueryList | null = null;
  const changed = (): void => {
    watch();
    tell();
  };
  const end = (): void => query?.removeEventListener('change', changed);
  const watch = (): void => {
    end();
    // A query asks for one density: each change needs another.
    query =
      typeof globalThis.matchMedia === 'function'
        ? globalThis.matchMedia(`(resolution: ${String(globalThis.devicePixelRatio)}dppx)`)
        : null;
    query?.addEventListener('change', changed);
  };
  watch();
  return end;
}

class Painter {
  readonly ref: { current: HTMLCanvasElement | null } = { current: null };
  private draw: Draw = () => undefined;
  drawnAt = -1;
  private canvas: HTMLCanvasElement | null = null;
  private g: CanvasRenderingContext2D | null = null;
  private off: (() => void) | null = null;

  readonly ask = (): void => {
    if (this.canvas === null) return;
    waiting.add(this);
    if (!stepping) later();
  };

  /** What the component draws now, on the canvas it has now. */
  take(draw: Draw): void {
    this.draw = draw;
    this.follow(this.ref.current);
    this.ask();
  }

  /** Follows the canvas that the component has now; null lets go of it. */
  follow(canvas: HTMLCanvasElement | null): void {
    if (canvas === this.canvas) return;
    this.off?.();
    this.off = null;
    this.canvas = canvas;
    this.g = canvas?.getContext('2d') ?? null;
    waiting.delete(this);
    if (canvas === null) return;
    // A font may have come while nobody listened.
    forgetWidths();
    const sizes = new ResizeObserver(this.ask);
    sizes.observe(canvas);
    const fonts = (): void => {
      forgetWidths();
      this.ask();
    };
    window.addEventListener('resize', this.ask);
    const unwatch = watchDots(this.ask);
    const { fonts: set } = document as { fonts?: FontFaceSet };
    set?.addEventListener('loadingdone', fonts);
    this.off = () => {
      sizes.disconnect();
      window.removeEventListener('resize', this.ask);
      unwatch();
      set?.removeEventListener('loadingdone', fonts);
    };
  }

  paint(): void {
    const { canvas, g } = this;
    if (canvas === null || g === null) return;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    const dots = globalThis.devicePixelRatio > 0 ? globalThis.devicePixelRatio : 1;
    const width = Math.round(w * dots);
    const height = Math.round(h * dots);
    // Setting either clears the canvas and is slow, even to the same value.
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    g.setTransform(dots, 0, 0, dots, 0, 0);
    g.clearRect(0, 0, w, h);
    this.draw(g, { w, h });
  }
}

export function useBoxCanvas(draw: Draw): BoxCanvas {
  const [painter] = useState(() => new Painter());
  useLayoutEffect(() => {
    painter.take(draw);
  });
  useLayoutEffect(
    () => () => {
      painter.follow(null);
    },
    [painter],
  );
  return painter;
}
