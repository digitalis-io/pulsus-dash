/**
 * Explore's alert coverage (#647 §4.1; ALR-040, T16-032, T16-035): the rules one of whose refs
 * hashes as the query whose result is on screen, read through the query cache, polled every 15 s,
 * failing closed, as the board's overlays (`boardAlerts.ts`).
 *
 * The shown query is hashed under each ref A–D (`exploreHashes`), since a rule may hold it as any
 * ref. Only the query of the displayed result is read, and only while it is the URL's `q` and the
 * chart is a 2D line: typing changes neither, and a run of another text that is pending or failed
 * hides every rule at once without a request. The key is `['data', 'alerts', 'explore', tenant,
 * scope epoch, lang, hash of ref A, fromMs, toMs]` (the four hashes follow from the first); each
 * read sends the key's own last answer, whose ETag goes as `If-None-Match`, and a 304 resolves to
 * that same object. The first failure that is not an abort hides every rule (no retry).
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useApi } from '../app/providers';
import type { AlertRuleOverlay, ExploreAlertOverlays, Tenant } from '../api/types';
import { useTimeContext } from '../state/useTimeContext';
import { ALERTS_POLL_MS, type PanelRule } from './boardAlerts';
import { jcs } from './links/hash';
import { sha256Hex } from './links/sha256';
import { ruleRef } from './overlays';
import { orderRules } from './states';
import { ta } from './t';

/** The refs Explore's query is hashed under. */
export const EXPLORE_REFS = ['A', 'B', 'C', 'D'] as const;

/** The synthetic panel of an Explore overlay rule. */
export const EXPLORE_PANEL = 'explore';

/** An entry of a window or query no longer shown is dropped after this long. */
const ALERTS_GC_MS = 60_000;

const NO_RULES: readonly PanelRule[] = Object.freeze([]);

/**
 * `queryHash([{ref, lang, text}], [ref])` for each of `EXPLORE_REFS`, in that order (T16-032). A
 * query that is not an expression is its own closure, so the four canonical forms differ only in
 * the ref's one ASCII byte: the text is escaped and encoded once (§4.4: ≤ 0.2 ms for 4 KB).
 */
export function exploreHashes(lang: 'promql' | 'logql', text: string): readonly string[] {
  const canonical = jcs([{ ref: 'A', lang, text }]);
  const bytes = new TextEncoder().encode(canonical);
  // The prefix `[{"lang":"…","ref":"` is ASCII: its length in chars is its length in bytes.
  const at = canonical.indexOf('"ref":"A"') + '"ref":"'.length;
  return EXPLORE_REFS.map((ref) => {
    bytes[at] = ref.charCodeAt(0);
    return `sha256:${sha256Hex(bytes)}`;
  });
}

/** The rules covering the shown query, in display order; none when the read failed. */
export interface ExploreAlerts {
  readonly rules: readonly PanelRule[];
  /** The last read failed (not an abort): nothing is shown. */
  readonly failed: boolean;
  /** The tenant slug of the rule links (`/t/{tenant}/alerts/rules/{uid}`). */
  readonly tenant: string;
}

function isAbort(e: unknown): boolean {
  return typeof e === 'object' && e !== null && 'name' in e && e.name === 'AbortError';
}

/** Each rule with its Explore link, in display order. */
function rulesOf(rules: readonly AlertRuleOverlay[]): readonly PanelRule[] {
  const out: PanelRule[] = [];
  for (const rule of rules) {
    const panel = rule.panels.find((p) => p.panel === EXPLORE_PANEL) ?? rule.panels[0];
    if (panel !== undefined) out.push({ rule, panel });
  }
  return orderRules(out);
}

/**
 * The rules covering `shown` (the query of the displayed result, null when none) while it is
 * `current` (the URL's `q`) and the chart is a 2D line (`line`); else none, with no request.
 */
export function useExploreAlerts(
  tenant: Tenant,
  lang: 'promql' | 'logql',
  shown: string | null,
  current: string,
  line: boolean,
): ExploreAlerts {
  const api = useApi();
  const queryClient = useQueryClient();
  const { window: w } = useTimeContext();
  const { fromMs, toMs } = w;
  const bound = shown !== null && shown === current && line;
  const hashes = useMemo(() => (shown === null ? null : exploreHashes(lang, shown)), [lang, shown]);
  const slug = tenant.slug;
  const queryKey = [
    'data',
    'alerts',
    'explore',
    slug,
    tenant.scopeEpoch ?? '',
    lang,
    hashes?.[0] ?? '',
    fromMs,
    toMs,
  ];
  const q = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      api.getExploreAlertOverlays(
        slug,
        hashes ?? [],
        { fromMs, toMs },
        queryClient.getQueryData<ExploreAlertOverlays>(queryKey),
        signal,
      ),
    enabled: bound && hashes !== null,
    refetchInterval: ALERTS_POLL_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: false,
    gcTime: ALERTS_GC_MS,
    staleTime: 0,
    retry: false,
  });
  const failed = bound && q.isError && !isAbort(q.error);
  const { data } = q;
  const rules = useMemo(() => (data === undefined ? NO_RULES : rulesOf(data.rules)), [data]);
  return useMemo(
    (): ExploreAlerts => ({ rules: !bound || failed ? NO_RULES : rules, failed, tenant: slug }),
    [bound, failed, rules, slug],
  );
}

/**
 * The note of a rule matched on a query its threshold does not compare (#647 §4.2): null when
 * the condition's query (`ruleRef`) is a matched ref (the line is drawn); else "Threshold on
 * query C", or "Threshold on another query of this rule" when the rule names none.
 */
export function exploreNote(r: PanelRule): string | null {
  const ref = ruleRef(r.rule);
  if (ref !== null && r.panel.refs.includes(ref)) return null;
  return ref === null
    ? ta('alerts.explore.thresholdOther')
    : ta('alerts.explore.thresholdOn', { ref });
}
