/**
 * The one query of a page whose text is the truth (T09-018, T09-020), whatever its language: in the address when it runs and
 * in the query field as it is typed. Each run is a step for the browser's Back and for Undo, which has a list of its own
 * (`Steps`): it changes the query alone, and never leaves the page.
 */
import { useQueryClient } from '@tanstack/react-query';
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
import { useSession } from '../../app/providers';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import type { FieldTurn, TextChange } from '../../editor/view';
import { readSaved, SAVED_PARAM, savedText, type SavedParam } from '../../state/savedParam';
import { ownOf, type Own } from '../saved/own';
import { Draft } from './draft';
import { Steps } from './steps';

export interface TextQuery {
  readonly draft: Draft;
  /** The query that runs, or is about to. */
  readonly now: () => string;
  /**
   * The same, for the field to follow. The address comes a moment later, and while another press is on its way it still has
   * the text before: a field that followed that would have another query's text for a moment, and a step to it for Ctrl+Z.
   */
  readonly value: string;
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
  /** What was typed and not run becomes a step of its own, so that Undo brings it back whatever comes next. */
  readonly settle: () => void;
  /** Changes it without a step; `isFilled`: the page fills it in by itself. */
  readonly amend: (change: (whole: string) => string, isFilled?: boolean) => void;
  /** The query is as the page filled it in, and nobody has touched it since. */
  readonly isFilled: () => boolean;
  /** Another one as soon as another query comes from outside the page, or `turn` says so: what waited is not about that. */
  readonly visit: () => string;
  readonly turnAway: () => void;
  /** Asks for `whole`, of no saved query: a step, before which what was typed has one of its own. */
  readonly clear: (whole: string) => void;
  readonly names: StepNames;
}

/** Which saved query the page is of (T09-022). None of these is a step. */
export interface StepNames {
  /** All that is asked for, with what is typed and not run. */
  readonly typed: () => string;
  /** The one now, with the state that a change of it must be sent with (`Steps.name`). */
  readonly now: () => SavedParam | null;
  /** Remembers this place: the step, its name, and what stands in the field. What it gives says whether the page is there still. */
  readonly here: () => () => boolean;
  /**
   * The page is about to go to `search`, where a saved one is opened: a step, before which what was typed has one of its own.
   * Undo and the field are there at once, so that nothing pressed in between is about the query before.
   */
  readonly open: (search: URLSearchParams) => void;
  /** What stands there was saved as `name`; it runs, if it hasn't yet. */
  readonly give: (name: SavedParam) => void;
  /** One's own changes in this tenant, as they are known beyond this page. */
  readonly own: Own;
  /** A change of `uid` made here, sent with the state `sent`, has made `got` of it. */
  readonly became: (uid: string, sent: string, got: string) => void;
  /** The page is of `uid` no more, nor is any step. */
  readonly forget: (uid: string) => void;
}

/** Puts what is asked for in the address, and which saved query that is of. */
export type SetQuery = (
  p: { readonly q: string; readonly saved: SavedParam | null },
  o: { readonly replace: boolean },
) => void;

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
  /** Another tenant begins with this one, after which `textOf` is asked about it. */
  readonly begin: (whole: string) => void;
  /** Which text that is, by a name that it keeps, and which there are: each has its own history in the field. */
  readonly fieldOf: (whole: string) => Omit<FieldTurn, 'was'>;
  /** Calls when another one is chosen. */
  readonly subscribe: (l: () => void) => () => void;
}
const ONE_FIELD = { is: '', all: [''] } as const;
/** A page that asks for nothing but its text. */
export const TEXT_ALONE: Whole = {
  textOf: (whole) => whole,
  withText: (_, text) => text,
  moved: () => undefined,
  begin: () => undefined,
  fieldOf: () => ONE_FIELD,
  subscribe: () => () => undefined,
};
const readQ = (search: URLSearchParams): string => search.get('q') ?? '';

export function useTextQuery(
  /** What the address asks for: the text, or all of it (`whole`). */
  q: string,
  /** Which saved query it says that is of. */
  saved: SavedParam | null,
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
  const queryClient = useQueryClient();
  const person = useSession().user.id;
  const begin = () => {
    const own = ownOf(queryClient, tenant, person);
    return { tenant, own, steps: new Steps(q, saved, own.states) };
  };
  const [mine, setMine] = useState(begin);
  if (mine.tenant !== tenant) setMine(begin());
  const { steps, own } = mine;
  const canUndo = useSyncExternalStore(steps.subscribe, () => steps.canUndo);
  /** Which text the field has. */
  const field = useRef(whole.fieldOf(q).is);
  /** Puts the text of `to` in the field; `isThere`: it has that one already, unless it is of another query. */
  const put = useCallback(
    (to: string, isThere = false) => {
      const text = whole.textOf(to);
      const next = whole.fieldOf(to);
      if (next.is !== field.current) editor.current?.reset(text, { ...next, was: field.current });
      else if (!isThere) editor.current?.reset(text);
      field.current = next.is;
      draft.set(text);
    },
    [draft, editor, whole],
  );
  // In the commit of an entry of the history. The text of a run of this page changes nothing here: the draft had it already,
  // and may have gone on since.
  const seen = useRef({ steps, q });
  const savedKey = savedText(saved);
  useLayoutEffect(() => {
    const before = seen.current;
    seen.current = { steps, q };
    const was = steps.now;
    if (before.steps !== steps) {
      whole.begin(q);
      // Also where it is the same: what was typed and not run was about the other one.
      put(q);
    } else if (steps.arrived(q, readSaved([[SAVED_PARAM, savedKey]]))) {
      whole.moved(was, q);
      put(q, true);
    }
  }, [steps, q, savedKey, key, whole, put]);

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
      const search = new URLSearchParams(location.search);
      const to = read(search);
      const { steps: mine } = seen.current;
      const was = mine.now;
      if (!mine.went(to, readSaved([...search]))) return;
      whole.moved(was, to);
      put(to);
    });
  }, [router, whole, read, put]);

  /** Asks for `to` when the field has `text`; false when that is so already. */
  const send = useCallback(
    (to: string, text: string, name?: SavedParam | null): boolean => {
      whole.moved(steps.now, to);
      put(to, whole.textOf(to) === text);
      if (!steps.run(to, name)) return false;
      set({ q: to, saved: steps.name }, { replace: false });
      return true;
    },
    [steps, set, whole, put],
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

  const settle = useCallback(() => {
    const typed = draft.get();
    if (typed !== whole.textOf(steps.now)) send(whole.withText(steps.now, typed), typed);
  }, [draft, send, steps, whole]);
  const act = useCallback(
    (make: (whole: string) => string) => {
      settle();
      return send(make(steps.now), draft.get());
    },
    [draft, send, steps, settle],
  );
  const turn = useCallback(
    (to: (whole: string) => void) => {
      settle();
      to(steps.now);
      put(steps.now);
    },
    [settle, steps, put],
  );
  const amend = useCallback(
    (make: (whole: string) => string, isFilled = false) => {
      const to = make(steps.now);
      steps.amend(to, isFilled);
      set({ q: to, saved: steps.name }, { replace: true });
    },
    [set, steps],
  );
  const clear = useCallback(
    (to: string) => {
      settle();
      send(to, draft.get(), null);
    },
    [draft, send, settle],
  );
  // An answer may come when the page is gone: it must not lead back to it.
  const isShown = useRef(false);
  useLayoutEffect(() => {
    isShown.current = true;
    return () => {
      isShown.current = false;
    };
  }, []);
  const names = useMemo<StepNames>(() => {
    /** Whether the page is there, of the same tenant. Its code stays while that of the next page is on its way: it is left by then. */
    const isHere = (): boolean => {
      const next = router?.state.navigation.location?.pathname;
      return (
        isShown.current &&
        seen.current.steps === steps &&
        (next === undefined || next === page.current)
      );
    };
    const rewrite = (): void => {
      if (isHere()) set({ q: steps.now, saved: steps.name }, { replace: true });
    };
    const typed = () => whole.withText(steps.now, draft.get());
    return {
      typed,
      now: () => steps.name,
      own,
      here: () => {
        const [at, uid, text] = [steps.at, steps.name?.uid, typed()];
        return () => isHere() && steps.at === at && steps.name?.uid === uid && typed() === text;
      },
      open: (search) => {
        settle();
        const to = read(search);
        const name = readSaved([...search]);
        whole.moved(steps.now, to);
        put(to);
        // The same query again: only its state may be another.
        if (!steps.run(to, name) && name !== null) steps.give(name);
      },
      give: (name) => {
        const text = draft.get();
        if (text !== whole.textOf(steps.now) && send(typed(), text, name)) return;
        steps.give(name);
        rewrite();
      },
      became: (uid, sent, got) => {
        const was = steps.name;
        steps.became(uid, sent, got);
        if (!isHere() || was?.uid !== uid || was.etag === steps.name?.etag) return;
        steps.give({ uid, etag: got });
        rewrite();
      },
      forget: (uid) => {
        if (steps.forget(uid)) rewrite();
      },
    };
  }, [set, steps, own, whole, draft, send, settle, read, put, router]);

  const go = useCallback(
    (was: string, to: string | null): boolean => {
      if (to === null) return false;
      whole.moved(was, to);
      put(to);
      set({ q: to, saved: steps.name }, { replace: false });
      return true;
    },
    [set, whole, put, steps],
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
  const isFilled = useCallback(() => steps.isFilled, [steps]);
  const visit = useCallback(() => `${tenant} ${String(steps.turns)}`, [steps, tenant]);
  const turnAway = useCallback(() => {
    steps.turn();
  }, [steps]);
  const subscribe = useCallback(
    (l: () => void) => {
      const ends = [steps.subscribe(l), whole.subscribe(l)];
      return () => {
        for (const end of ends) end();
      };
    },
    [steps, whole],
  );
  const value = useSyncExternalStore(subscribe, now);

  return useMemo(
    () => ({
      draft,
      now,
      value,
      change,
      run,
      undo,
      redo,
      canUndo,
      act,
      turn,
      settle,
      amend,
      isFilled,
      visit,
      turnAway,
      clear,
      names,
    }),
    [
      draft,
      now,
      value,
      change,
      run,
      undo,
      redo,
      canUndo,
      act,
      turn,
      settle,
      amend,
      isFilled,
      visit,
      turnAway,
      clear,
      names,
    ],
  );
}
