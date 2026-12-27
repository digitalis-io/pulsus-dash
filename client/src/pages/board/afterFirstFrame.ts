import { useEffect, useState } from 'react';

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
