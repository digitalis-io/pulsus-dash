/**
 * The one query of the log page (T09-018): its text is the truth, in the address when it runs and in the query field as it
 * is typed. Clicks, chips and the search box are edits of that text, and each that runs is a step for Back and for Undo.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { editQuery, type Edit, type FieldParser, type Refusal } from '../../editor/lang/logql/edit';
import type { QueryEditorHandle } from '../../editor/QueryEditorHost';
import type { useLogsParams } from '../../state/useLogsParams';
import { Draft } from './draft';

/** What an entry of the history is marked with when the entry before it has the query before it. */
const STEP = { logStep: true } as const;
const isStep = (state: unknown): boolean =>
  (state as { readonly logStep?: unknown } | null)?.logStep === true;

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
): LogQueryControl {
  const navigate = useNavigate();
  const { state } = useLocation() as { state: unknown };
  const [draft] = useState(() => new Draft(q));
  useLayoutEffect(() => {
    draft.set(q);
  }, [draft, q]);

  // What was made by clicks in this visit: the parsers they added to a text, and the query before each.
  const [made] = useState(() => ({
    parsers: new Map<string, readonly FieldParser[]>(),
    before: new Map<string, string>(),
  }));
  const [hasBefore, setHasBefore] = useState<ReadonlySet<string>>(() => new Set());
  const undone = useRef<string[]>([]);

  const step = useCallback(
    (text: string) => {
      remember(made.before, text, q);
      setHasBefore(new Set(made.before.keys()));
      set({ q: text }, { replace: false, state: STEP });
    },
    [made, q, set],
  );

  const run = useCallback(
    (text: string) => {
      undone.current = [];
      if (text !== q) step(text);
    },
    [q, step],
  );

  const apply = useCallback(
    (edits: Edit | readonly Edit[]) => {
      const before = draft.get();
      const r = editQuery({ text: before, added: made.parsers.get(before) ?? [] }, edits, {
        labels,
      });
      if (!r.ok) return r.reason;
      if (r.splices.length === 0 && before === q) return 'same';
      remember(made.parsers, r.text, r.added);
      editor.current?.change({ before, splices: r.splices, stretches: r.stretches });
      draft.set(r.text);
      run(r.text);
      return null;
    },
    [draft, made, labels, q, editor, run],
  );

  const stepHere = isStep(state);
  const undo = useCallback(() => {
    // Typed and never run: that goes first.
    if (draft.get() !== q && editor.current !== null) {
      draft.set(q);
      // The field follows the draft only through its value, which hasn't changed.
      editor.current.reset(q);
      return true;
    }
    const before = made.before.get(q);
    if (stepHere) void navigate(-1);
    else if (before !== undefined) set({ q: before }, { replace: false });
    else return false;
    undone.current.push(q);
    return true;
  }, [draft, q, made, stepHere, navigate, set, editor]);

  const redo = useCallback(() => {
    const text = undone.current.pop();
    if (text === undefined) return false;
    step(text);
    return true;
  }, [step]);

  const canUndo = stepHere || hasBefore.has(q);
  return useMemo(
    () => ({ draft, apply, run, undo, redo, canUndo }),
    [draft, apply, run, undo, redo, canUndo],
  );
}
