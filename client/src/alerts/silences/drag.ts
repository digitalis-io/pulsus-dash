/** Moving a silence in a picture of time: from where it was taken hold of, in steps, by the pointer or the arrows. */
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { heldStart, moved, resized, type When } from './when';
import { MIN } from './zoned';

export interface Grip {
  /** The silence as it was. */
  readonly was: When;
  /** The start of the time that was taken hold of: a repeating one has many in sight. */
  readonly start: number;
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
  /** Let go, or moved by a key: this is how it stays. */
  readonly onDone?: (w: When) => void;
  /** How far a drag goes: in days, and in minutes of a day. */
  readonly far: (dx: number, dy: number) => { readonly days: number; readonly minutes: number };
  /** A press beside the silence. */
  readonly onPress: (e: PointerEvent<HTMLElement>) => void;
  /** A drag beside it. */
  readonly onPan?: (dx: number, done: boolean) => void;
}) {
  const grip = useRef<Grip | null>(null);
  const last = useRef<When | null>(null);
  const [dragging, setDragging] = useState(false);
  const change = (
    was: When,
    part: Grip['part'],
    days: number,
    minutes: number,
    start: number,
  ): void => {
    if (part === null) return;
    const next =
      part === 'all'
        ? moved(was, days, minutes, p.now, start)
        : resized(was, part, days * 1440 + minutes, p.now);
    last.current = next;
    p.onChange(next);
  };
  return {
    dragging,
    onPointerDown: (e: PointerEvent<HTMLElement>): void => {
      if (e.button !== 0) return;
      const el = e.target as HTMLElement;
      const block = el.closest<HTMLElement>('[data-block]');
      const edge = el.closest<HTMLElement>('[data-edge]')?.dataset['edge'];
      const part = block === null ? null : edge === 'start' || edge === 'end' ? edge : 'all';
      grip.current = {
        was: p.when,
        start: block === null ? heldStart(p.when, p.now) : Number(block.dataset['block']),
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
      const at = snapped(g.start + minutes * MIN, 15);
      change(
        g.was,
        g.part,
        days,
        g.part === 'all' ? (at - g.start) / MIN : Math.round(minutes / 15) * 15,
        g.start,
      );
    },
    onPointerUp: (e: PointerEvent<HTMLElement>): void => {
      const g = grip.current;
      grip.current = null;
      if (g === null) return;
      if (dragging) {
        setDragging(false);
        if (g.part === null) p.onPan?.(e.clientX - g.x, true);
        else if (last.current !== null) p.onDone?.(last.current);
      } else if (g.part === null && !p.begun) p.onPress(e);
    },
    onPointerCancel: (): void => {
      grip.current = null;
      setDragging(false);
    },
    /** The arrows on the block that starts at `start`: up and down by `step` minutes, with Shift its end. */
    onKey: (e: KeyboardEvent, days: number, minutes: number, start: number): boolean => {
      if (days === 0 && minutes === 0) return false;
      e.preventDefault();
      const part = e.shiftKey || p.begun ? 'end' : 'all';
      change(p.when, part, part === 'end' ? 0 : days, minutes, start);
      if (last.current !== null) p.onDone?.(last.current);
      return true;
    },
  };
}
