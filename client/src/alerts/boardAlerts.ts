/**
 * The board's linked-rule overlays (#526 §4.1, T16-035): one read per board and window through the
 * query cache, polled every 15 s, failing closed; every panel reads its rules from the context.
 *
 * The key is `['data', 'alerts', tenant, scope epoch, board, fromMs, toMs]`: a window or epoch
 * change is a new key, so an old window's late answer fills only its own entry, and Refresh now
 * (every `['data']` query) reads it again. Each read sends the key's own last answer, whose ETag
 * goes as `If-None-Match`; a 304 resolves to that same object, so nothing re-renders. Entries of
 * windows no longer shown go after a minute. The first failure that is not an abort hides every
 * rule at once (no retry), although the cache keeps the last answer.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useMemo, useState } from 'react';
import { useApi } from '../app/providers';
import type { AlertOverlayPanel, AlertRuleOverlay, BoardAlertOverlays, Tenant } from '../api/types';
import { useTimeContext } from '../state/useTimeContext';
import { orderRules } from './states';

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

/** The poll until the alert feed (#640) pushes changes. */
export const ALERTS_POLL_MS = 15_000;
/** An entry of a window no longer shown is dropped after this long. */
const ALERTS_GC_MS = 60_000;

function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'name' in e && e.name === 'AbortError';
}

/** Each panel's rules, in display order. */
export function rulesByPanel(
  rules: readonly AlertRuleOverlay[],
): ReadonlyMap<string, readonly PanelRule[]> {
  const by = new Map<string, PanelRule[]>();
  for (const rule of rules) {
    for (const panel of rule.panels) {
      const list = by.get(panel.panel);
      if (list === undefined) by.set(panel.panel, [{ rule, panel }]);
      else list.push({ rule, panel });
    }
  }
  return new Map([...by].map(([id, list]) => [id, orderRules(list)]));
}

/** The board's linked rules in the shown window; no request while `enabled` is false. */
export function useBoardAlerts(tenant: Tenant, boardUid: string, enabled: boolean): BoardAlerts {
  const api = useApi();
  const queryClient = useQueryClient();
  const { window: w } = useTimeContext();
  const { fromMs, toMs } = w;
  const queryKey = ['data', 'alerts', tenant.slug, tenant.scopeEpoch ?? '', boardUid, fromMs, toMs];
  const q = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api.getBoardAlertOverlays(
        boardUid,
        { fromMs, toMs },
        queryClient.getQueryData<BoardAlertOverlays>(queryKey),
        signal,
      ),
    enabled: enabled && boardUid !== '',
    refetchInterval: ALERTS_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    gcTime: ALERTS_GC_MS,
    staleTime: 0,
    retry: false,
  });
  const failed = q.isError && !isAbort(q.error);
  const { data } = q;
  // Stable across renders: the panels write their format and title in, the list reads them.
  const [formats] = useState(() => new Map<string, (v: number) => string>());
  const [titles] = useState(() => new Map<string, string>());
  const slug = tenant.slug;
  return useMemo(
    (): BoardAlerts => ({
      byPanel: failed || data === undefined ? NO_BOARD_ALERTS.byPanel : rulesByPanel(data.rules),
      failed,
      board: boardUid,
      tenant: slug,
      formats,
      titles,
      announce: NO_BOARD_ALERTS.announce,
    }),
    [failed, data, boardUid, slug, formats, titles],
  );
}

/** The panel's linked rules in display order; [] when none or the read failed. */
export function usePanelAlerts(panelId: string): readonly PanelRule[] {
  return useContext(BoardAlertsContext).byPanel.get(panelId) ?? NO_RULES;
}
