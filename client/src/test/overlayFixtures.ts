/** Board overlay fixtures (#526): a linked rule and its panel link, with every field filled. */
import type { AlertRuleOverlay, BoardAlertOverlays } from '../api/types';
import type { PanelRule } from '../alerts/boardAlerts';

const NO_COUNTS = {
  total: 0,
  firing: 0,
  silenced: 0,
  maintenance: 0,
  pending: 0,
  nodata: 0,
  error: 0,
};

/** A threshold rule `> 1.5 · 5m` at SEV2, Normal, linked to panel `p-1` in sync. */
export function overlayRule(over: Partial<AlertRuleOverlay> = {}): AlertRuleOverlay {
  return {
    uid: 'r-1',
    kind: 'threshold',
    for: '5m',
    title: 'checkout p99',
    severity: 'SEV2',
    paused: false,
    condition: { type: 'threshold', ref: 'A', op: 'above', value: 1.5 },
    queryRefs: ['A'],
    panels: [{ panel: 'p-1', refs: ['A'], link: { state: 'inSync' } }],
    state: 'normal',
    counts: { ...NO_COUNTS, total: 5 },
    problem: 'exact',
    problemKeys: [],
    spans: [],
    steps: [],
    marks: [],
    truncated: false,
    ...over,
  };
}

/** The rule as its first panel shows it. */
export function panelRule(over: Partial<AlertRuleOverlay> = {}): PanelRule {
  const rule = overlayRule(over);
  const panel = rule.panels[0];
  if (panel === undefined) throw new Error('overlayRule: no panel');
  return { rule, panel };
}

/** A board's answer of these rules for 12:00–13:00 on 2026-11-19. */
export function boardOverlays(
  rules: readonly AlertRuleOverlay[],
  etag: string | null = 'W/"1"',
): BoardAlertOverlays {
  return {
    board: 'b-1',
    from: Date.UTC(2026, 10, 19, 12),
    to: Date.UTC(2026, 10, 19, 13),
    rules,
    etag,
  };
}
