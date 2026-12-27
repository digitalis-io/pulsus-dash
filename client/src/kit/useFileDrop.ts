/**
 * Files that are dropped anywhere on the document (#888). Without it a browser opens them in place of the app, so
 * they are taken also where nothing can be done with them. A dialog passes `first`: it hears of them before the
 * page beneath, which leaves alone what is taken already.
 */
import { useEffect, useRef, useState } from 'react';

/** `take` null: they are only kept from the browser. True while files are over the window. */
export function useFileDrop(
  take: ((files: readonly File[]) => void) | null,
  first = false,
): boolean {
  const [over, setOver] = useState(false);
  const latest = useRef(take);
  useEffect(() => {
    latest.current = take;
  });
  useEffect(() => {
    const on = (e: DragEvent): void => {
      if (e.type === 'dragleave') {
        if (e.relatedTarget === null) setOver(false);
        return;
      }
      if (e.defaultPrevented || e.dataTransfer?.types.includes('Files') !== true) return;
      e.preventDefault();
      const drop = e.type === 'drop';
      setOver(!drop && latest.current !== null);
      if (drop) latest.current?.([...e.dataTransfer.files]);
      else if (latest.current === null) e.dataTransfer.dropEffect = 'none';
    };
    const events = ['dragover', 'dragleave', 'drop'] as const;
    for (const x of events) document.addEventListener(x, on, first);
    return () => {
      for (const x of events) document.removeEventListener(x, on, first);
    };
  }, [first]);
  return over;
}
