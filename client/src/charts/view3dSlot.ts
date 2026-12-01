/**
 * The 3D button's place in a host's action row (owner request 2026-11-30): a board panel's header
 * tools and Explore's chart toolbar show the button; the chart inside reports its 3D state and
 * the opener through this slot instead of drawing its own key over the plot. A chart without a
 * slot (the dev gallery, full screen, the editor's preview) keeps its own button.
 */
import { createContext, useMemo, useState } from 'react';
import type { View3dState } from '../engine/api';

/** What the chart gives its host: its 3D state and how to open the 3D workspace. */
export interface View3dEntry {
  readonly state: View3dState;
  /** Opens the workspace, zooming from `origin` (the host's element, else the chart's host). */
  readonly open: (origin: Element | null) => void;
}

/** The host's slot: a 3D chart sets its entry, and clears it (null) when it goes. */
export interface View3dSlot {
  readonly set: (entry: View3dEntry | null) => void;
}

export const View3dSlotContext = createContext<View3dSlot | null>(null);

/** A host's slot and the entry of the 3D chart inside it (null: no 3D chart, the button hides). */
export function useView3dSlot(): readonly [View3dEntry | null, View3dSlot] {
  const [entry, setEntry] = useState<View3dEntry | null>(null);
  const slot = useMemo<View3dSlot>(() => ({ set: setEntry }), []);
  return [entry, slot];
}
