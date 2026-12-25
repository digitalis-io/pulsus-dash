/**
 * For an overlay whose notice of a failed load gives way to the overlay itself (#769): each has its own
 * focus scope, and the second would return the focus to the first, which is gone. When the component
 * goes and the focus is lost, it returns to the element that had it as the component first rendered.
 */
import { useEffect, useState } from 'react';

export function useReturnFocus(): void {
  const [from] = useState(() => document.activeElement);
  useEffect(
    () => () => {
      // After the overlay's own restore, which is in an animation frame.
      requestAnimationFrame(() => {
        setTimeout(() => {
          const el = document.activeElement;
          const lost = el === null || el === document.body || !el.isConnected;
          if (lost && from instanceof HTMLElement && from.isConnected) from.focus();
        }, 0);
      });
    },
    [from],
  );
}
