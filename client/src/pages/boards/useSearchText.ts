/**
 * What is typed in the Boards page's search (#877): at once here, and in the address a moment after the
 * typing stops, or as the page is left (`flush`). The address has the last word when someone else changed
 * the search or the folder in it: Back, Forward, a link.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { cutQuery, type BoardsParams, type SetBoardsParams } from '../../state/useBoardsParams';
import { stillOn, useRouterInstance } from '../../state/useLeaving';

const WRITE_MS = 250;

interface SearchText {
  readonly text: string;
  readonly type: (text: string) => void;
  /** Writes what still waits, so that Back from the next page shows it. */
  readonly flush: () => Promise<void>;
}

export function useSearchText({ q, folder }: BoardsParams, set: SetBoardsParams): SearchText {
  const [text, setText] = useState(q);
  const { key } = useLocation();
  const router = useRouterInstance();
  /** The search this page wrote and has not seen in the address yet. */
  const written = useRef<string | null>(null);
  /** What waits to be written, and the page's address it belongs to. */
  const pending = useRef<{ readonly text: string; readonly entry: string | null } | null>(null);
  const timer = useRef(0);
  const flush = useCallback(async (): Promise<void> => {
    window.clearTimeout(timer.current);
    const now = pending.current;
    pending.current = null;
    if (now === null || !stillOn(router, now.entry)) return;
    const said = cutQuery(now.text);
    written.current = said;
    await set({ q: said }, { replace: true });
  }, [router, set]);
  /** With the address of then: its time may have changed since the key was pressed. */
  const latest = useRef(flush);
  useEffect(() => {
    latest.current = flush;
  }, [flush]);
  const type = useCallback(
    (next: string): void => {
      setText(next);
      pending.current = { text: next, entry: router?.state.location.key ?? null };
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => void latest.current(), WRITE_MS);
    },
    [router],
  );
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    [],
  );
  const seen = useRef({ key, q, folder });
  useEffect(() => {
    const was = seen.current;
    if (was.key === key) return;
    seen.current = { key, q, folder };
    const own = written.current === q;
    written.current = null;
    // Something else in the address changed, such as its time: what is typed stays, and goes there.
    if (own || (was.q === q && was.folder === folder)) {
      if (pending.current !== null) pending.current = { ...pending.current, entry: key };
      return;
    }
    pending.current = null;
    window.clearTimeout(timer.current);
    setText(q);
  }, [key, q, folder]);
  return { text, type, flush };
}
