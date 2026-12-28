/**
 * What Undo makes of the settings that are held beside a draft (#888 D4; T28 §4.7): those of before the edits, as
 * long as nobody but the edits has changed them. A save drops what is held, and Undo doesn't bring it back.
 */
import type { HeldFields } from './kindChange';

export interface HeldUndo {
  /** An edit left `held` for `panel`. */
  readonly note: (panel: string, held: HeldFields | null) => void;
  /** What to hold for `panel` once the edits since `was` are undone; `now` is held there. */
  readonly back: (
    panel: string,
    now: HeldFields | null,
    was: HeldFields | null,
  ) => HeldFields | null;
}

export function heldUndo(): HeldUndo {
  // Of the last edit, not the first: each can move the places of what is held, which makes a new object.
  let last: { readonly panel: string; readonly held: HeldFields | null } | null = null;
  return {
    note: (panel, held) => {
      last = { panel, held };
    },
    back: (panel, now, was) => {
      const mine = last?.panel === panel && last.held === now;
      last = null;
      return mine ? was : now;
    },
  };
}
