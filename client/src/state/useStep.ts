/** A step that goes by an element's width, for what a style sheet can't do; it changes in the frame in which the width does. */
import { useCallback, useSyncExternalStore } from 'react';

/** `of`: the step at a width in px; 0: nothing is laid out. */
export function useStep<S extends string | number | undefined>(
  element: HTMLElement | null,
  of: (width: number) => S,
): S {
  const follow = useCallback(
    (changed: () => void) => {
      if (element === null || typeof ResizeObserver === 'undefined') return () => undefined;
      const sizes = new ResizeObserver(changed);
      sizes.observe(element);
      return () => {
        sizes.disconnect();
      };
    },
    [element],
  );
  return useSyncExternalStore(follow, () => of(element?.clientWidth ?? 0));
}
