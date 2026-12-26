/**
 * The board's linked-rule overlays (#526 §4.1, T16-035): one read per board and window through the
 * query cache, polled every 15 s, failing closed; every panel reads its rules from the context.
 *
 * The key is `['data', 'alerts', tenant, scope epoch, board, fromMs, toMs]`: a window or epoch
 * change is a new key, so an old window's late answer fills only its own entry, and Refresh now
 * (every `['data']` query) reads it again. Each read sends the key's own last answer, whose ETag
 * goes as `If-None-Match`; a 304 resolves to that same object, so nothing re-renders. While a new
 * window's first read runs, the board's last answer stays (#856): else each refresh would take the
 * lanes' band from the charts and give it back. Entries of
 * windows no longer shown go after a minute. The first failure that is not an abort hides every
 * rule at once (no retry), although the cache keeps the last answer.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import { useApi, useSession } from '../app/providers';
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
  /**
   * Explore's rules (#647): rows show the matched refs and the threshold's note instead of the
   * link state, and only Open rule.
   */
  readonly explore?: true;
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

/** The alert that the board was opened for (#793), on the panel that has its chart. */
export interface AlertShown {
  readonly panel: string;
  readonly rule: string;
  readonly fromMs: number;
  /** Null: it still runs. */
  readonly toMs: number | null;
}
export const AlertShownContext = createContext<AlertShown | null>(null);

/** The poll until the alert feed (#640) pushes changes. */
export const ALERTS_POLL_MS = 15_000;
/** An entry of a window no longer shown is dropped after this long. */
const ALERTS_GC_MS = 60_000;

function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'name' in e && e.name === 'AbortError';
}

/**
 * An overlay read (the board's, #526, and Explore's, #647) under `['data', 'alerts', ...key,
 * fromMs, toMs]` of the shown window: polled, kept a minute, never retried; each read gets the
 * key's own last answer as `prior` (a 304 resolves to it). `failed`: the last read failed, not by
 * an abort (fail closed). `keep`: until a new window's first read settles, `data` is what the key's
 * other windows answered last, unless their last read failed.
 */
export function useOverlayRead<T>(
  key: readonly unknown[],
  read: (
    w: { readonly fromMs: number; readonly toMs: number },
    prior: T | undefined,
    signal: AbortSignal,
  ) => Promise<T>,
  enabled: boolean,
  keep = false,
): { readonly data: T | undefined; readonly failed: boolean } {
  const queryClient = useQueryClient();
  const { fromMs, toMs } = useTimeContext().window;
  const queryKey = ['data', 'alerts', ...key, fromMs, toMs];
  const lastAnswer = (): T | undefined => {
    let [at, last]: [number, T | undefined] = [0, undefined];
    for (const { state } of queryClient
      .getQueryCache()
      .findAll({ queryKey: queryKey.slice(0, -2) })) {
      const failed = state.status === 'error' && !isAbort(state.error);
      const settled = failed ? state.errorUpdatedAt : state.dataUpdatedAt;
      // At the same moment a failure counts.
      if (settled < at || (settled === at && !failed)) continue;
      at = settled;
      last = failed ? undefined : (state.data as T | undefined);
    }
    return last;
  };
  const q = useQuery({
    queryKey,
    queryFn: ({ signal }) => read({ fromMs, toMs }, queryClient.getQueryData<T>(queryKey), signal),
    enabled,
    refetchInterval: ALERTS_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    gcTime: ALERTS_GC_MS,
    staleTime: 0,
    retry: false,
  });
  const pending = keep && enabled && q.isPending;
  return { data: pending ? lastAnswer() : q.data, failed: q.isError && !isAbort(q.error) };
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
  const { data, failed } = useOverlayRead<BoardAlertOverlays>(
    [tenant.slug, tenant.scopeEpoch ?? '', boardUid],
    (w, prior, signal) => api.getBoardAlertOverlays(boardUid, w, prior, signal),
    enabled && boardUid !== '',
    true,
  );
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

/** The session's tenant of the route's slug (its scope epoch keys the alert reads). */
export function useSessionTenant(slug: string): Tenant {
  const session = useSession();
  return useMemo(
    () => session.tenants.find((x) => x.slug === slug) ?? { slug, name: slug },
    [session.tenants, slug],
  );
}

/**
 * An alert list's open state and the rule it opens at (#526 part B, #647): `onOpenRule` (a chart
 * chip, a lane span, a menu) remembers the focused element (`opener`, which a list over a full
 * screen dialog is anchored at) and opens the list at the rule; closing the list puts focus back
 * there and forgets it.
 */
export function useAlertsList(): {
  readonly isOpen: boolean;
  readonly focusRule: string | null;
  readonly opener: RefObject<HTMLElement | null>;
  readonly onOpenRule: (uid: string | null) => void;
  readonly onOpenChange: (open: boolean) => void;
} {
  const [isOpen, setOpen] = useState(false);
  const [focusRule, setFocusRule] = useState<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const onOpenRule = useCallback((uid: string | null): void => {
    const at = document.activeElement;
    opener.current = at instanceof HTMLElement && at !== document.body ? at : null;
    setFocusRule(uid);
    setOpen(true);
  }, []);
  const onOpenChange = useCallback((open: boolean): void => {
    setOpen(open);
    if (open) return;
    setFocusRule(null);
    const el = opener.current;
    // Cleared: a later opening from the badge or the menu returns focus by its own (its trigger).
    opener.current = null;
    if (el?.isConnected === true) {
      requestAnimationFrame(() => {
        el.focus({ preventScroll: true });
      });
    }
  }, []);
  return { isOpen, focusRule, opener, onOpenRule, onOpenChange };
}
