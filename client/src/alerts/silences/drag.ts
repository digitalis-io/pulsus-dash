/** Moving a silence in a picture of time: from where it was taken hold of, in steps, by the pointer or the arrows. */
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { moved, resized, startOf, type When } from './when';
import { MIN } from './zoned';

export interface Grip {
  /** The silence as it was. */
  readonly was: When;
  readonly part: 'all' | 'start' | 'end' | null;
  readonly x: number;
  readonly y: number;
}
/** Less than this is a press, not a drag. */
const SLACK = 4;

export const snapped = (ms: number, minutes: number): number =>
  Math.round(ms / (minutes * MIN)) * minutes * MIN;

export function useDrag(p: {
  readonly when: When;
  readonly now: number;
  /** It has begun: only its end moves. */
  readonly begun: boolean;
  readonly onChange: (w: When) => void;
  /** How far a drag goes: in days, and in minutes of a day. */
  readonly far: (dx: number, dy: number) => { readonly days: number; readonly minutes: number };
  /** A press beside the silence. */
  readonly onPress: (e: PointerEvent<HTMLElement>) => void;
  /** A drag beside it. */
  readonly onPan?: (dx: number, done: boolean) => void;
}) {
  const grip = useRef<Grip | null>(null);
  const [dragging, setDragging] = useState(false);
  const change = (was: When, part: Grip['part'], days: number, minutes: number): void => {
    if (part === 'all') p.onChange(moved(was, days, minutes, p.now));
    else if (part !== null) p.onChange(resized(was, part, days * 1440 + minutes, p.now));
  };
  return {
    dragging,
    onPointerDown: (e: PointerEvent<HTMLElement>): void => {
      if (e.button !== 0) return;
      const el = e.target as HTMLElement;
      const isOn = el.closest('[data-block]') !== null;
      const edge = el.closest<HTMLElement>('[data-edge]')?.dataset['edge'];
      const part = !isOn ? null : edge === 'start' || edge === 'end' ? edge : 'all';
      grip.current = {
        was: p.when,
        // The start of one that has begun stays: whatever is taken hold of moves its end.
        part: part !== null && p.begun ? 'end' : part,
        x: e.clientX,
        y: e.clientY,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e: PointerEvent<HTMLElement>): void => {
      const g = grip.current;
      if (g === null) return;
      const [dx, dy] = [e.clientX - g.x, e.clientY - g.y];
      if (!dragging && Math.hypot(dx, dy) < SLACK) return;
      setDragging(true);
      if (g.part === null) {
        p.onPan?.(dx, false);
        return;
      }
      const { days, minutes } = p.far(dx, dy);
      // The start (or the end) comes to a quarter of an hour, wherever it was.
      const from = startOf(g.was, p.now);
      const at = snapped(from + minutes * MIN, 15);
      change(
        g.was,
        g.part,
        days,
        g.part === 'all' ? (at - from) / MIN : Math.round(minutes / 15) * 15,
      );
    },
    onPointerUp: (e: PointerEvent<HTMLElement>): void => {
      const g = grip.current;
      grip.current = null;
      if (g === null) return;
      if (dragging) {
        setDragging(false);
        if (g.part === null) p.onPan?.(e.clientX - g.x, true);
      } else if (g.part === null && !p.begun) p.onPress(e);
    },
    onPointerCancel: (): void => {
      grip.current = null;
      setDragging(false);
    },
    /** The arrows on the block: up and down by `step` minutes, with Shift its end. */
    onKey: (e: KeyboardEvent, days: number, minutes: number): boolean => {
      if (days === 0 && minutes === 0) return false;
      e.preventDefault();
      const part = e.shiftKey || p.begun ? 'end' : 'all';
      change(p.when, part, part === 'end' ? 0 : days, minutes);
      return true;
    },
  };
}
