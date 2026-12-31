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
  /**
   * Changes what the page asks for beside the text in the field, as a step of its own, with what is typed in it; false when
   * nothing changed.
   */
  readonly act: (change: (whole: string) => string) => boolean;
  /** `to` chooses which text the field has; what was typed in it runs first. No step. */
  readonly turn: (to: (whole: string) => void) => void;
  /** Changes it without a step. */
  readonly amend: (change: (whole: string) => string) => void;
}

/** Puts what is asked for in the address. */
export type SetQuery = (p: { readonly q: string }, o: { readonly replace: boolean }) => void;

/**
 * A page that asks for more than the text in its field, all of it in one string: that is what Undo and Back go through. The
 * string holds the text, and which of several it is, is for the page to say.
 */
export interface Whole {
  readonly textOf: (whole: string) => string;
  /** `whole` with another text in the field. */
  readonly withText: (whole: string, text: string) => string;
  /** One is about to take the place of another, before `textOf` is asked about it. */
  readonly moved: (was: string, to: string) => void;
}
const TEXT_ALONE: Whole = {
  textOf: (whole) => whole,
  withText: (_, text) => text,
  moved: () => undefined,
};
const readQ = (search: URLSearchParams): string => search.get('q') ?? '';

export function useTextQuery(
  /** What the address asks for: the text, or all of it (`whole`). */
  q: string,
  set: SetQuery,
  editor: RefObject<QueryEditorHandle | null>,
  /** Whose queries Undo goes through. */
  tenant: string,
  /** Of a page that asks for more, and how it reads that from an address. Both stay the same. */
  whole: Whole = TEXT_ALONE,
  read: (search: URLSearchParams) => string = readQ,
): TextQuery {
  const { key } = useLocation();
  const [draft] = useState(() => new Draft(whole.textOf(q)));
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
    const was = steps.now;
    if (steps.arrived(q) || (before.steps !== steps && before.q !== q)) {
      whole.moved(was, q);
      draft.set(whole.textOf(q));
    }
  }, [draft, steps, q, key, whole]);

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
      const to = read(new URLSearchParams(location.search));
      const { steps: mine } = seen.current;
      const was = mine.now;
      if (!mine.went(to)) return;
      whole.moved(was, to);
      const text = whole.textOf(to);
      editor.current?.reset(text);
      draft.set(text);
    });
  }, [router, editor, draft, whole, read]);

  /** Asks for `to` when the field has `text`; false when that is so already. */
  const send = useCallback(
    (to: string, text: string, from = steps.now): boolean => {
      whole.moved(from, to);
      const next = whole.textOf(to);
      if (next !== text) editor.current?.reset(next);
      draft.set(next);
      if (!steps.run(to)) return false;
      set({ q: to }, { replace: false });
      return true;
    },
    [draft, steps, set, editor, whole],
  );
  const run = useCallback(
    (text: string) => {
      const typed = draft.get() !== text;
      // The address doesn't change, so the field wouldn't follow it.
      if (!send(whole.withText(steps.now, text), text) && typed) editor.current?.reset(text);
    },
    [draft, editor, send, steps, whole],
  );
  const change = useCallback(
    (text: string, c: TextChange) => {
      editor.current?.change(c);
      return send(whole.withText(steps.now, text), text);
    },
    [editor, send, steps, whole],
  );

  const act = useCallback(
    (make: (whole: string) => string) => {
      const text = draft.get();
      // Two changes: which text the field has goes by the second one.
      const typed = whole.withText(steps.now, text);
      whole.moved(steps.now, typed);
      return send(make(typed), text, typed);
    },
    [draft, send, steps, whole],
  );
  const turn = useCallback(
    (to: (whole: string) => void) => {
      const typed = draft.get();
      if (typed !== whole.textOf(steps.now)) send(whole.withText(steps.now, typed), typed);
      to(steps.now);
      const text = whole.textOf(steps.now);
      editor.current?.reset(text);
      draft.set(text);
    },
    [draft, send, steps, editor, whole],
  );
  const amend = useCallback(
    (make: (whole: string) => string) => {
      const to = make(steps.now);
      steps.amend(to);
      set({ q: to }, { replace: true });
    },
    [set, steps],
  );

  const go = useCallback(
    (was: string, to: string | null): boolean => {
      if (to === null) return false;
      whole.moved(was, to);
      const text = whole.textOf(to);
      editor.current?.reset(text);
      draft.set(text);
      set({ q: to }, { replace: false });
      return true;
    },
    [draft, set, editor, whole],
  );
  const undo = useCallback(
    (by = 1) => {
      const was = steps.now;
      const ran = whole.textOf(was);
      // Typed and never run: that goes first.
      if (draft.get() !== ran && editor.current !== null) {
        editor.current.reset(ran);
        draft.set(ran);
        return true;
      }
      return go(was, steps.undo(by));
    },
    [draft, steps, editor, go, whole],
  );
  const redo = useCallback(() => {
    const was = steps.now;
    return go(was, steps.redo());
  }, [steps, go]);
  const now = useCallback(() => whole.textOf(steps.now), [steps, whole]);

  return useMemo(
    () => ({ draft, now, change, run, undo, redo, canUndo, act, turn, amend }),
    [draft, now, change, run, undo, redo, canUndo, act, turn, amend],
  );
}
