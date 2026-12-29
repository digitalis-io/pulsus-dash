/**
 * What is typed for a value mapping and not stored, over every mappings editor of one window (#423; VIZ-144, T28 §4.2):
 * the panel editor's, or a table column's. Closing that window with one asks first, as with a draft override. Each
 * `MappingsField` reports its own here, so that no part between it and the window has to know.
 */
import { createContext, useCallback, useMemo, useRef, useState } from 'react';

/** The question a close has asked. */
export interface Asked {
  /** The editor that has the focus next. */
  readonly target: string;
  /** What was typed in each then: an edit since asks anew. */
  readonly typed: ReadonlyMap<string, string>;
}

export interface MappingDrafts {
  /** The editor `id` has `typed` that isn't stored; null: nothing. */
  readonly report: (id: string, typed: string | null) => void;
  readonly asked: Asked | null;
}

export const MappingDraftsContext = createContext<MappingDrafts | null>(null);

/** For the window: what its editors get, and `ask`, whether a close has to wait. */
export function useMappingDrafts(): {
  readonly drafts: MappingDrafts;
  readonly ask: () => boolean;
} {
  const typed = useRef(new Map<string, string>());
  const [asked, setAsked] = useState<Asked | null>(null);
  const report = useCallback((id: string, now: string | null): void => {
    if (now === null) typed.current.delete(id);
    else typed.current.set(id, now);
  }, []);
  const ask = useCallback((): boolean => {
    const now = typed.current;
    const [target] = now.keys();
    if (target === undefined) return false;
    const same =
      asked?.typed.size === now.size && [...now].every(([id, x]) => asked.typed.get(id) === x);
    if (same) return false;
    setAsked({ target, typed: new Map(now) });
    return true;
  }, [asked]);
  const drafts = useMemo(() => ({ report, asked }), [report, asked]);
  return { drafts, ask };
}
