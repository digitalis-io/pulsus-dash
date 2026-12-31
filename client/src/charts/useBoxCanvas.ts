/** A canvas that a page draws boxes on by itself. */
import { useRef, useState, type RefObject } from 'react';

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

export function onFrame(_step: (now: number) => void): () => void {
  return () => undefined;
}

export function useBoxCanvas(_draw: Draw): BoxCanvas {
  const ref = useRef<HTMLCanvasElement>(null);
  const [ask] = useState(() => () => undefined);
  return { ref, ask };
}
