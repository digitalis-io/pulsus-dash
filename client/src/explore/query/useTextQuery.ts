/**
 * The one query of a page whose text is the truth (T09-018, T09-020), whatever its language: in the address when it runs and
 * in the query field as it is typed. Each run is a step for the browser's Back and for Undo, which has a list of its own
 * (`Steps`): it changes the query alone, and never leaves the page.
 */
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import {
  NavigationType,
  UNSAFE_DataRouterContext as DataRouterContext,
  useLocation,
} from 'react-router';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import type { TextChange } from '../../editor/view';
import { Draft } from './draft';
import { Steps } from './steps';

export interface TextQuery {
  readonly draft: Draft;
  /** The query that runs, or is about to. */
  readonly now: () => string;
  /** Runs `text`, which came of this change of the draft, made by a press; false when that runs already: no new step. */
  readonly change: (text: string, c: TextChange) => boolean;
  /** Runs a whole text. */
  readonly run: (text: string) => void;
  /** The step before, or so many before; false without one. */
  readonly undo: (by?: number) => boolean;
  readonly redo: () => boolean;
  readonly canUndo: boolean;
}

/** Puts a query in the address. `beside`: what it had there, when Undo and Redo go back to it. */
export type SetQuery = (
  p: { readonly q: string; readonly beside?: string },
  o: { readonly replace: boolean },
) => void;

export function useTextQuery(
  q: string,
  set: SetQuery,
  editor: RefObject<QueryEditorHandle | null>,
  /** Whose queries Undo goes through. */
  tenant: string,
  /** What the address has beside the query that belongs to it. */
  beside?: string,
): TextQuery {
  const { key } = useLocation();
  const [draft] = useState(() => new Draft(q));
  // Another tenant begins a list of its own, with the query it comes with.
  const [own, setOwn] = useState(() => ({ tenant, steps: new Steps(q) }));
  if (own.tenant !== tenant) setOwn({ tenant, steps: new Steps(q) });
  const { steps } = own;
  const canUndo = useSyncExternalStore(steps.subscribe, () => steps.canUndo);
  // In the commit of an entry of the history. The text of a run of this page changes nothing here: the draft had it already,
  // and may have gone on since.
  const seen = useRef({ steps, q });
  useLayoutEffect(() => {
    const before = seen.current;
    seen.current = { steps, q };
    if (steps.arrived(q) || (before.steps !== steps && before.q !== q)) draft.set(q);
    if (beside !== undefined && steps.now === q) steps.note(beside);
  }, [draft, steps, q, key, beside]);

  // Back and Forward, as the router says it: the page may draw the entry later, or never when it is the one drawn already, and
  // the text and Undo must be where the address is by the next press.
  const router = useContext(DataRouterContext)?.router;
  const { pathname } = useLocation();
  const page = useRef(pathname);
  useLayoutEffect(() => {
    page.current = pathname;
  }, [pathname]);
  useLayoutEffect(() => {
    if (router === undefined) return undefined;
    // What else the router says comes with the action of the last navigation. One that Back has overtaken never arrives: then
    // the entry is the one it was.
    let at = router.state.location.key;
    let isUnderWay = false;
    return router.subscribe(({ historyAction, location, navigation }) => {
      const hasArrived = isUnderWay || location.key !== at;
      isUnderWay = navigation.state !== 'idle';
      if (isUnderWay || !hasArrived) return;
      at = location.key;
      if (historyAction !== NavigationType.Pop || location.pathname !== page.current) return;
      const text = new URLSearchParams(location.search).get('q') ?? '';
      if (!seen.current.steps.went(text)) return;
      editor.current?.reset(text);
      draft.set(text);
    });
  }, [router, editor, draft]);

  const send = useCallback(
    (text: string): boolean => {
      draft.set(text);
      if (!steps.run(text)) return false;
      set({ q: text }, { replace: false });
      return true;
    },
    [draft, steps, set],
  );
  const run = useCallback(
    (text: string) => {
      const typed = draft.get() !== text;
      // The address doesn't change, so the field wouldn't follow it.
      if (!send(text) && typed) editor.current?.reset(text);
    },
    [draft, editor, send],
  );
  const change = useCallback(
    (text: string, c: TextChange) => {
      editor.current?.change(c);
      return send(text);
    },
    [editor, send],
  );

  const go = useCallback(
    (text: string | null): boolean => {
      if (text === null) return false;
      editor.current?.reset(text);
      draft.set(text);
      const { beside: had } = steps;
      set({ q: text, ...(had === undefined ? {} : { beside: had }) }, { replace: false });
      return true;
    },
    [draft, set, editor, steps],
  );
  const undo = useCallback(
    (by = 1) => {
      // Typed and never run: that goes first.
      if (draft.get() !== steps.now && editor.current !== null) {
        editor.current.reset(steps.now);
        draft.set(steps.now);
        return true;
      }
      return go(steps.undo(by));
    },
    [draft, steps, editor, go],
  );
  const redo = useCallback(() => go(steps.redo()), [steps, go]);
  const now = useCallback(() => steps.now, [steps]);

  return useMemo(
    () => ({ draft, now, change, run, undo, redo, canUndo }),
    [draft, now, change, run, undo, redo, canUndo],
  );
}
