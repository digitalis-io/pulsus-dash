/**
 * The board's alert authoring (#527 §3.4, §4.1): which panel's alert window or promote dialog is
 * open, and what every entry needs of the board. Each entry (the panel menu, the Inspector, a row's
 * Edit) asks `open`; the panel whose id the request names mounts the window. `savedPanel` is the
 * saved board's panel when the draft has not changed it, else null: an alert links to a saved
 * panel (ALR-089). Outside a board there is none.
 */
import { createContext, useContext } from 'react';
import type { DataPanelSpec } from '../api/types';
import type { InspectRequest } from '../inspector/types';

export type AuthoringRequest =
  | {
      readonly kind: 'create';
      readonly panelId: string;
      readonly inspect?: InspectRequest;
      /** A display threshold dragged to create the alert (#673 §4.5). */
      readonly threshold?: { readonly value: number; readonly op: 'above' | 'below' };
    }
  | { readonly kind: 'edit'; readonly panelId: string; readonly uid: string }
  | { readonly kind: 'promote'; readonly panelId: string }
  | {
      readonly kind: 'link';
      readonly panelId: string;
      readonly uid: string;
      readonly view: 'compare' | 'resync';
    };

export interface AlertAuthoring {
  readonly request: AuthoringRequest | null;
  open(r: AuthoringRequest): void;
  close(): void;
  readonly board: { readonly uid: string; readonly title: string; readonly version: number };
  savedPanel(id: string): DataPanelSpec | null;
}

export const AlertAuthoringContext = createContext<AlertAuthoring | null>(null);

/**
 * The panel whose alert window or promote dialog is open, else null: what a panel frame reads to
 * keep its run going while the window shows its chart, and its alert list to close. It changes
 * only when one opens or closes.
 */
export const AlertWindowPanelContext = createContext<string | null>(null);

export function useAlertAuthoring(): AlertAuthoring | null {
  return useContext(AlertAuthoringContext);
}
