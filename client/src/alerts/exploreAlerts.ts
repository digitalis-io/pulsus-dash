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
import { useMemo } from 'react';
import { useApi } from '../app/providers';
import type { ExploreAlertOverlays, Tenant } from '../api/types';
import { rulesByPanel, useOverlayRead, type PanelRule } from './boardAlerts';
import { jcs } from './links/hash';
import { sha256Hex } from './links/sha256';
import { ruleRef } from './overlays';
import { ta } from './t';

/** The refs Explore's query is hashed under. */
export const EXPLORE_REFS = ['A', 'B', 'C', 'D'] as const;

/** The synthetic panel of an Explore overlay rule. */
export const EXPLORE_PANEL = 'explore';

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
  const bound = shown !== null && shown === current && line;
  const hashes = useMemo(() => (shown === null ? null : exploreHashes(lang, shown)), [lang, shown]);
  const slug = tenant.slug;
  const read = useOverlayRead<ExploreAlertOverlays>(
    [EXPLORE_PANEL, slug, tenant.scopeEpoch ?? '', lang, hashes?.[0] ?? ''],
    (w, prior, signal) => api.getExploreAlertOverlays(slug, hashes ?? [], w, prior, signal),
    bound && hashes !== null,
  );
  const failed = bound && read.failed;
  const { data } = read;
  const rules = useMemo(
    () =>
      data === undefined ? NO_RULES : (rulesByPanel(data.rules).get(EXPLORE_PANEL) ?? NO_RULES),
    [data],
  );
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
