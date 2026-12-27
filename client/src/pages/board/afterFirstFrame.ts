import { useEffect, useState } from 'react';

/**
 * False in the task that mounts the editor, true from the next animation frame, or from the
 * `frames`th: the Thresholds, Legend and Overrides fields mount in the first, the Style section's
 * Axes and Tooltip in the second, so opening the editor is not one long task
 * (`bench:rooms-long-tasks`; the threshold rows then follow over the next frames).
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
