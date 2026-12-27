/**
 * Files that are dropped anywhere on the document (#888). Without it a browser opens them in place of the app, so
 * they are taken also where nothing is done with them. A dialog passes `first`: it hears of them before the page
 * beneath, which leaves alone what is taken already. `over`: files are over the window, or gone from it.
 */
import { useEffect, useRef } from 'react';

const EVENTS = ['dragover', 'dragleave', 'drop'] as const;

export function useFileDrop(
  take: (files: readonly File[]) => void,
  first = false,
  over?: (on: boolean) => void,
): void {
  const latest = useRef({ take, over });
  useEffect(() => {
    latest.current = { take, over };
  });
  useEffect(() => {
    const on = (e: DragEvent): void => {
      const now = latest.current;
      if (e.type === 'dragleave') {
        if (e.relatedTarget === null) now.over?.(false);
        return;
      }
      if (e.defaultPrevented || !e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      now.over?.(e.type !== 'drop');
      if (e.type === 'drop') now.take([...e.dataTransfer.files]);
    };
    for (const x of EVENTS) document.addEventListener(x, on, first);
    return () => {
      for (const x of EVENTS) document.removeEventListener(x, on, first);
    };
  }, [first]);
}
