/** The focus after a dialog or a change of the rows (#877). */
import { useCallback, useEffect, useRef } from 'react';

/** Nothing has the focus: what had it is gone. */
export function focusLost(): boolean {
  const now = document.activeElement;
  return now === null || now === document.body || !now.isConnected;
}

/** How often to look whether a menu or dialog on its way out has gone. */
const EXIT_POLL_MS = 16;

/**
 * Runs what it is given once a closed dialog has given the focus back, or let it go: a menu or dialog on
 * its way out still holds it.
 */
export function useAfterDialog(): (then: () => void) => void {
  const timer = useRef(0);
  const frame = useRef(0);
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      window.clearTimeout(timer.current);
    },
    [],
  );
  return useCallback((then) => {
    const settle = (): void => {
      if (document.querySelector('[data-exiting]') === null) then();
      else timer.current = window.setTimeout(settle, EXIT_POLL_MS);
    };
    // After the dialog's own restore, which is in an animation frame.
    frame.current = requestAnimationFrame(() => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(settle, 0);
    });
  }, []);
}
