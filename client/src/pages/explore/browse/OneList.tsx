import { useEffect, useMemo, useRef, type JSX, type ReactNode } from 'react';
import { cx } from '../../../kit/cx';
import styles from './browse.module.css';
import { toSearch, TraysContext, type TraysControl } from './traysContext';

/** A list by itself, as in a popover: the keys go from its search into it and back, and nowhere else. */
export function OneList({ children }: { readonly children: ReactNode }): JSX.Element {
  const root = useRef<HTMLDivElement>(null);
  const enter = useRef<(() => boolean) | null>(null);
  const control = useMemo<TraysControl>(
    () => ({
      enter: (_id, focus) => {
        enter.current = focus;
        return () => {
          if (enter.current === focus) enter.current = null;
        };
      },
      cross: () => false,
      into: () => enter.current?.() === true,
      search: (id) => {
        toSearch(root.current, id);
      },
    }),
    [],
  );
  // One comes to look for something: its search is open, and takes the focus after the box itself.
  useEffect(() => {
    const t = setTimeout(() => {
      const el = root.current?.querySelector('[data-tray]');
      if (el instanceof HTMLElement) toSearch(root.current, el.dataset['tray'] ?? '');
    }, 0);
    return () => {
      clearTimeout(t);
    };
  }, []);
  return (
    <TraysContext.Provider value={control}>
      <div ref={root} className={cx(styles['oneList'])}>
        {children}
      </div>
    </TraysContext.Provider>
  );
}
