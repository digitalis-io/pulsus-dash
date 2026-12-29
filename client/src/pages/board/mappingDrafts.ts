/**
 * What is typed for a value mapping and not stored, over every mappings editor of one window (#423; VIZ-144, T28 §4.2):
 * the panel editor's, or a table column's. Closing that window with one asks first, as with a draft override; and the
 * rows are held here, above the sections, so that another visualisation keeps them as it keeps a draft card. Each
 * `MappingsField` talks to this over a context, so that no part between it and the window has to know.
 */
import { createContext, useCallback, useMemo, useRef, useState } from 'react';
import type { MappingRow } from '../../boards/mappingRows';

/** The question a close has asked. */
export interface Asked {
  /** The editor that has the focus next. */
  readonly target: string;
  /** What was typed in each then: an edit since asks anew. */
  readonly typed: ReadonlyMap<string, string>;
}

/** Whose rows they are. */
export interface Owner {
  /** `panel`, `column`, or the card's. */
  readonly id: string;
  /** What the card is about, by which a new card in its place is known (a kind without overrides was between). */
  readonly about: string;
}

export interface MappingDrafts {
  /** The editor `id` has `typed` that isn't stored; null: nothing, or it isn't on screen. */
  readonly report: (id: string, typed: string | null) => void;
  readonly asked: Asked | null;
  /** The rows that `owner` had with something typed in them; null for none. */
  readonly kept: (owner: Owner) => readonly MappingRow[] | null;
  /** `rows` of `owner` have something typed in them; null: nothing any more. */
  readonly keep: (owner: Owner, rows: readonly MappingRow[] | null) => void;
  /** The editor of `owner` has left the screen; its rows stay. */
  readonly leave: (owner: Owner) => void;
  /** The rows of `id` are for itself alone from now on: its card was removed, and may come back. */
  readonly onlyFor: (id: string) => void;
}

export const MappingDraftsContext = createContext<MappingDrafts | null>(null);

interface Entry {
  readonly about: string;
  readonly rows: readonly MappingRow[];
  /** Its editor isn't on screen: another card may take them over. */
  readonly left: boolean;
}

/** For the window: what its editors get, and `ask`, whether a close has to wait. */
export function useMappingDrafts(): {
  readonly drafts: MappingDrafts;
  readonly ask: () => boolean;
} {
  const typed = useRef(new Map<string, string>());
  const held = useRef(new Map<string, Entry>());
  const [asked, setAsked] = useState<Asked | null>(null);
  const report = useCallback((id: string, now: string | null): void => {
    if (now === null) typed.current.delete(id);
    else typed.current.set(id, now);
  }, []);
  const kept = useCallback(({ id, about }: Owner): readonly MappingRow[] | null => {
    const own = held.current.get(id);
    if (own !== undefined) return own.rows;
    return [...held.current.values()].find((x) => x.left && x.about === about)?.rows ?? null;
  }, []);
  const keep = useCallback(({ id, about }: Owner, rows: readonly MappingRow[] | null): void => {
    // Those it took over from a card that is gone, or that nobody wants.
    for (const [other, x] of held.current)
      if (other !== id && x.left && x.about === about) held.current.delete(other);
    if (rows === null) held.current.delete(id);
    else held.current.set(id, { about, rows, left: false });
  }, []);
  const leave = useCallback(({ id }: Owner): void => {
    const own = held.current.get(id);
    if (own !== undefined) held.current.set(id, { ...own, left: true });
  }, []);
  const onlyFor = useCallback((id: string): void => {
    const own = held.current.get(id);
    if (own !== undefined) held.current.set(id, { ...own, about: '' });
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
  const drafts = useMemo(
    () => ({ report, asked, kept, keep, leave, onlyFor }),
    [report, asked, kept, keep, leave, onlyFor],
  );
  return { drafts, ask };
}
