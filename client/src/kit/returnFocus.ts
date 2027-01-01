/**
 * For an overlay whose notice of a failed load gives way to the overlay itself (#769): each has its own
 * focus scope, and the second would return the focus to the first, which is gone. When the component
 * goes and the focus is lost, it returns to the element that had it as the component first rendered, or, when that is gone
 * too, to what `or` names.
 */
import { useEffect, useRef, useState } from 'react';

export function useReturnFocus(or?: () => HTMLElement | null): void {
  const other = useRef(or);
  useEffect(() => {
    other.current = or;
  });
  const [from] = useState(() => document.activeElement as HTMLElement | null);
  useEffect(
    () => () => {
      if (from === null) return;
      const page = from.ownerDocument;
      // After the overlay's own restore, which is in an animation frame.
      requestAnimationFrame(() => {
        setTimeout(() => {
          const el = page.activeElement;
          const lost = el === null || el === page.body || !el.isConnected;
          if (lost) (from.isConnected ? from : (other.current?.() ?? null))?.focus();
        }, 0);
      });
    },
    [from],
  );
}
