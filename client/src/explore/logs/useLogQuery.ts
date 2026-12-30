/**
 * The one query of the log page (T09-018): its text is the truth, in the address when it runs and in the query field as it
 * is typed. Clicks, chips and the search box are edits of that text, and each that runs is a step for the browser's Back and
 * for Undo. Undo has a list of its own (`Steps`): it changes the query alone, and never leaves the page.
 */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { useLocation } from 'react-router';
import { editQuery, type Edit, type FieldParser, type Refusal } from '../../editor/lang/logql/edit';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import type { useLogsParams } from '../../state/useLogsParams';
import { Draft } from './draft';
import { Steps } from './steps';

/** Texts remembered of a visit. */
const MOST = 200;

function remember<V>(m: Map<string, V>, key: string, value: V): void {
  m.delete(key);
  m.set(key, value);
  if (m.size > MOST) m.delete(m.keys().next().value ?? '');
}

export interface LogQueryControl {
  readonly draft: Draft;
  /**
   * Makes the edits in the text as it stands, typed or run, and runs it. Null when that is done; `same` when the query says so
   * already; else why not, and nothing has changed.
   */
  readonly apply: (edits: Edit | readonly Edit[]) => Refusal | 'same' | null;
  /** Runs a whole text. */
  readonly run: (text: string) => void;
  /** The step before; false without one. */
  readonly undo: () => boolean;
  readonly redo: () => boolean;
  readonly canUndo: boolean;
}

export function useLogQuery(
  q: string,
  set: ReturnType<typeof useLogsParams>['set'],
  editor: RefObject<QueryEditorHandle | null>,
  /** Names of labels and metadata, for `editQuery`; undefined while they aren't known. */
  labels: readonly string[] | undefined,
  /** Whose queries Undo goes through. */
  tenant: string,
): LogQueryControl {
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
  }, [draft, steps, q, key]);

  // The parsers that clicks added to a text in this visit.
  const [parsers] = useState(() => new Map<string, readonly FieldParser[]>());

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

  const apply = useCallback(
    (edits: Edit | readonly Edit[]) => {
      const before = draft.get();
      const r = editQuery({ text: before, added: parsers.get(before) ?? [] }, edits, {
        labels,
      });
      if (!r.ok) return r.reason;
      if (r.splices.length === 0 && before === steps.now) return 'same';
      remember(parsers, r.text, r.added);
      editor.current?.change({ before, splices: r.splices, stretches: r.stretches });
      send(r.text);
      return null;
    },
    [draft, steps, parsers, labels, editor, send],
  );

  const go = useCallback(
    (text: string | null): boolean => {
      if (text === null) return false;
      editor.current?.reset(text);
      draft.set(text);
      set({ q: text }, { replace: false });
      return true;
    },
    [draft, set, editor],
  );
  const undo = useCallback(() => {
    // Typed and never run: that goes first.
    if (draft.get() !== steps.now && editor.current !== null) {
      editor.current.reset(steps.now);
      draft.set(steps.now);
      return true;
    }
    return go(steps.undo());
  }, [draft, steps, editor, go]);
  const redo = useCallback(() => go(steps.redo()), [steps, go]);

  return useMemo(
    () => ({ draft, apply, run, undo, redo, canUndo }),
    [draft, apply, run, undo, redo, canUndo],
  );
}
