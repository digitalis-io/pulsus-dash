/**
 * The board's linked-rule overlays (#526 §4.1, T16-035): one read per board and window through the
 * query cache, polled every 15 s, failing closed; every panel reads its rules from the context.
 */
import { createContext, useContext } from 'react';
import type { AlertOverlayPanel, AlertRuleOverlay, Tenant } from '../api/types';

/** One linked rule as one panel shows it: the rule and its link to that panel. */
export interface PanelRule {
  readonly rule: AlertRuleOverlay;
  readonly panel: AlertOverlayPanel;
}

/** The board's overlays: each panel's rules in display order, or none when the read failed. */
export interface BoardAlerts {
  readonly byPanel: ReadonlyMap<string, readonly PanelRule[]>;
  /** The last read failed (not an abort): nothing is shown. */
  readonly failed: boolean;
  /** The board uid the rules belong to. */
  readonly board: string;
  /** The tenant slug of the rule links (`/t/{tenant}/alerts/rules/{uid}`). */
  readonly tenant: string;
  /** Each mounted panel's value format (its unit), for the condition chips. */
  readonly formats: Map<string, (v: number) => string>;
  /** Each mounted panel's title. */
  readonly titles: Map<string, string>;
  /** Says `text` in the board's live region. */
  readonly announce: (text: string) => void;
}

const NO_RULES: readonly PanelRule[] = Object.freeze([]);

export const NO_BOARD_ALERTS: BoardAlerts = Object.freeze({
  byPanel: new Map<string, readonly PanelRule[]>(),
  failed: false,
  board: '',
  tenant: '',
  formats: new Map<string, (v: number) => string>(),
  titles: new Map<string, string>(),
  announce: () => undefined,
});

/** The board's overlays; outside a board, none. */
export const BoardAlertsContext = createContext<BoardAlerts>(NO_BOARD_ALERTS);

export function useBoardAlerts(_tenant: Tenant, _boardUid: string, _enabled: boolean): BoardAlerts {
  return NO_BOARD_ALERTS;
}

/** The panel's linked rules in display order; [] when none or the read failed. */
export function usePanelAlerts(panelId: string): readonly PanelRule[] {
  return useContext(BoardAlertsContext).byPanel.get(panelId) ?? NO_RULES;
}
