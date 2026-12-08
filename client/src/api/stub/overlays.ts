/**
 * The stub's board overlay read (#526 §3.1): every stub rule linked to the board, once, in uid
 * order, with its panels (links `unverified`, as the stub's rules), its evaluated state and counts
 * (`StubRules.setState`; never evaluated: `normal`) and no history in the window (no spans, steps,
 * marks or problem keys).
 */
import type { AlertRuleSpec } from '../../alerts/spec';
import type { AlertRuleOverlay, OverlayRuleState, RuleState } from '../types';
import type { StubRuleState } from './rules';

/** A stub rule as the overlay read sees it. */
export interface StubLinkedRule {
  readonly uid: string;
  readonly spec: AlertRuleSpec;
  readonly state: StubRuleState | undefined;
}

/** The rule list's state as the board's: Resolved shows as Normal. */
const boardState = (s: RuleState): OverlayRuleState => (s === 'resolved' ? 'normal' : s);

export function stubOverlays(rules: readonly StubLinkedRule[], board: string): AlertRuleOverlay[] {
  return rules
    .filter((r) => (r.spec.links ?? []).some((l) => l.board === board))
    .sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0))
    .map((r): AlertRuleOverlay => {
      const c = r.state?.counts ?? {};
      const counts = {
        firing: c.firing ?? 0,
        silenced: 0,
        maintenance: 0,
        pending: c.pending ?? 0,
        nodata: c.nodata ?? 0,
        error: c.error ?? 0,
      };
      const total = Object.values(counts).reduce((s, n) => s + n, 0);
      return {
        uid: r.uid,
        kind: r.spec.kind,
        for: r.spec.for,
        title: r.spec.title,
        severity: r.spec.severity as AlertRuleOverlay['severity'],
        paused: false,
        condition: { ...r.spec.condition },
        queryRefs: r.spec.queries.map((q) => q.ref),
        panels: (r.spec.links ?? [])
          .filter((l) => l.board === board)
          .map((l) => ({ panel: l.panel, refs: [...l.refs], link: { state: 'unverified' } })),
        state: boardState(r.state?.state ?? 'normal'),
        counts: { total, ...counts },
        problem: 'exact',
        problemKeys: [],
        spans: [],
        steps: [],
        marks: [],
        truncated: false,
      };
    });
}
