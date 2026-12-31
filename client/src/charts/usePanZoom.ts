/** The wheel, drag, fingers and flights of a zoomable picture. */
import { useState, type RefObject } from 'react';
import type { Frame, View } from '../vis/panZoom';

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

export function usePanZoom(_o: PanZoomOptions): PanZoomControl {
  const [control] = useState(() => ({
    view: () => ({ s: 1, px: 0, py: 0 }),
    set: () => undefined,
    fly: () => undefined,
    stop: () => undefined,
    whole: () => undefined,
    step: () => undefined,
  }));
  return control;
}
