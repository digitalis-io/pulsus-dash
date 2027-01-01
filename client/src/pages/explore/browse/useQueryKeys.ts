/** The keys of a query page outside of its fields: `/` for the search, `\` for the lists, Undo and Redo. */
import { useEffect, type RefObject } from 'react';
import { inTextField } from '../../../kit/inTextField';
import type { Act } from './QueryActions';

/** Where AltGr makes a sign, it comes with Alt, and on some systems with Ctrl. */
const isSign = (e: KeyboardEvent, sign: string): boolean =>
  e.key === sign && (e.getModifierState('AltGraph') || !(e.altKey || e.ctrlKey || e.metaKey));

export function useQueryKeys(p: {
  readonly box: RefObject<HTMLElement | null>;
  readonly onUndo: Act;
  readonly onRedo: Act;
  readonly onFold: () => void;
}): void {
  const { box, onUndo, onRedo, onFold } = p;
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      const target = e.composedPath()[0] ?? e.target;
      if (inTextField(target)) return;
      if (target instanceof Element && target.closest('[role="dialog"]') !== null) return;
      if (isSign(e, '/')) box.current?.focus();
      else if (isSign(e, '\\')) onFold();
      else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'z') {
        const act = e.shiftKey ? onRedo : onUndo;
        if (act === null) return;
        act();
      } else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [box, onUndo, onRedo, onFold]);
}
