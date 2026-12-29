import { useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * False in the task that mounts the editor, true from the next animation frame, or from the
 * `frames`th: the Unit, Thresholds and Legend fields mount first, the Overrides a frame later, the
 * Style section's Axes and Tooltip last, so opening the editor is not one long task
 * (`bench:rooms-long-tasks`; the threshold rows follow over the next frames).
 */
export function useAfterFirstFrame(frames = 1): boolean {
  const [left, setLeft] = useState(frames);
  useEffect(() => {
    if (left === 0) return undefined;
    const id = requestAnimationFrame(() => {
      setLeft(left - 1);
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, [left]);
  return left === 0;
}

/** Rows mounted per animation frame while a field reveals its rows after mounting. */
const ROWS_PER_FRAME = 2;

/**
 * How many of `total` rows to render: `first` in the mount's own task, then `ROWS_PER_FRAME` more
 * per animation frame until every row present then is shown; from then on, all of them.
 */
export function useRevealedRows(total: number, first = 0): number {
  const [revealed, setRevealed] = useState<number | 'all'>(first);
  const totalRef = useRef(total);
  useLayoutEffect(() => {
    totalRef.current = total;
  });
  useEffect(() => {
    if (revealed === 'all') return;
    const id = requestAnimationFrame(() => {
      setRevealed((r) => {
        if (r === 'all') return r;
        const next = r + ROWS_PER_FRAME;
        return next >= totalRef.current ? 'all' : next;
      });
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, [revealed]);
  return revealed === 'all' ? total : Math.min(revealed, total);
}
