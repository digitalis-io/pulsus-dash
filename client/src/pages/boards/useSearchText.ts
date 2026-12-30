/**
 * What is typed in the Boards page's search (#877): at once here, and in the address a moment after the
 * typing stops. The address has the last word when someone else changed it: Back, Forward, a link.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { cutQuery, type BoardsParams } from '../../state/useBoardsParams';
import { stillOn, useRouterInstance } from '../../state/useLeaving';

const WRITE_MS = 250;

export function useSearchText(
  q: string,
  set: (p: Partial<BoardsParams>, o?: { readonly replace: boolean }) => void,
): readonly [string, (text: string) => void] {
  const [text, setText] = useState(q);
  const { key } = useLocation();
  const router = useRouterInstance();
  /** The search this page wrote and has not seen in the address yet. */
  const written = useRef<string | null>(null);
  /** A write that waits; it belongs to the page's address of then. */
  const timer = useRef(0);
  const type = useCallback(
    (next: string): void => {
      setText(next);
      window.clearTimeout(timer.current);
      const entry = router?.state.location.key ?? null;
      timer.current = window.setTimeout(() => {
        const said = cutQuery(next);
        if (!stillOn(router, entry)) return;
        written.current = said;
        set({ q: said }, { replace: true });
      }, WRITE_MS);
    },
    [router, set],
  );
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  const seen = useRef(key);
  useEffect(() => {
    if (seen.current === key) return;
    seen.current = key;
    const own = written.current === q;
    written.current = null;
    if (own) return;
    window.clearTimeout(timer.current);
    setText(q);
  }, [key, q]);
  return [text, type];
}
