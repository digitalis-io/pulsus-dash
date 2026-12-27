import { useEffect, useState } from 'react';

/**
 * False in the task that mounts the editor, true from the next animation frame: the Thresholds,
 * Legend, Axes and Tooltip fields mount then, so opening the editor is not one long task (`bench:rooms-long-tasks`;
 * the threshold rows then follow over the next frames).
 */
export function useAfterFirstFrame(): boolean {
  const [after, setAfter] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      setAfter(true);
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, []);
  return after;
}
