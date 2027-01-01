/**
 * The stub's board overlay read (#526 §3.1, #674 §3.5): every stub rule linked to the board, once,
 * in uid order, with its panels whose link is not unlinked (each with its evaluated state and
 * drift), its evaluated state and counts (`StubRules.setState`; never evaluated: `normal`) and no
 * history in the window (no spans, steps, marks or problem keys). A rule with no such panel is
 * left out, as the server leaves out unlinked links.
 */
import type { LinkEval } from '../../alerts/links/state';
import type { AlertRuleSpec } from '../../alerts/spec';
import type { AlertRuleOverlay, OverlayRuleState, RuleState } from '../types';
import type { StubRuleState } from './rules';

/** A stub rule as the overlay read sees it. */
export interface StubLinkedRule {
  readonly uid: string;
  readonly spec: AlertRuleSpec;
  readonly state: StubRuleState | undefined;
  /** Its links to the board read, each evaluated against the board's head. */
  readonly links: readonly {
    readonly panel: string;
    readonly refs: readonly string[];
    readonly ev: LinkEval;
  }[];
}

/** The rule list's state as the board's: Resolved shows as Normal. */
const boardState = (s: RuleState): OverlayRuleState =>
  s === 'resolved' ? 'normal' : s === 'nolines' ? 'nodata' : s;

/** The rules of `rules` (each with its links to the board read) as the board's overlays. */
export function stubOverlays(rules: readonly StubLinkedRule[]): AlertRuleOverlay[] {
  return rules
    .map((r) => ({ ...r, links: r.links.filter((l) => l.ev.state !== 'unlinked') }))
    .filter((r) => r.links.length > 0)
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
        panels: r.links.map((l) => ({
          panel: l.panel,
          refs: [...l.refs],
          link: {
            state: l.ev.state === 'drifted' ? 'drifted' : 'inSync',
            ...(l.ev.drift === undefined ? {} : { drift: l.ev.drift }),
          },
        })),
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
