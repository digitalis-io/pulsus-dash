/** The board's alert authoring context (#527 §3.4). Stub until the implementation lands. */
import { createContext, useContext } from 'react';
import type { DataPanelSpec } from '../api/types';
import type { InspectRequest } from '../inspector/types';

export type AuthoringRequest =
  | { readonly kind: 'create'; readonly panelId: string; readonly inspect?: InspectRequest }
  | { readonly kind: 'edit'; readonly panelId: string; readonly uid: string }
  | { readonly kind: 'promote'; readonly panelId: string };

export interface AlertAuthoring {
  readonly request: AuthoringRequest | null;
  open(r: AuthoringRequest): void;
  close(): void;
  readonly board: { readonly uid: string; readonly title: string; readonly version: number };
  savedPanel(id: string): DataPanelSpec | null;
}

export const AlertAuthoringContext = createContext<AlertAuthoring | null>(null);

export function useAlertAuthoring(): AlertAuthoring | null {
  return useContext(AlertAuthoringContext);
}
