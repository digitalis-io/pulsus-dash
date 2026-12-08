/**
 * A linked rule's state as the board shows it (ALR-091, product 07 Table 3.2): its glyph and name,
 * the display order (#526 §4.3: state, SEV1 to SEV4, title, uid) and the panel badge: the worst
 * state's glyph and name, the rule count when more than one, the worst firing severity's health
 * (Table 3.3), Unknown for Error and NoData, muted otherwise, and ≠ when any link has drifted.
 */
import type { OverlayRuleState } from '../api/types';
import type { PanelRule } from './boardAlerts';
import { ta } from './t';

/** The badge's colour: a health state, or muted. */
export type BadgeHealth = 'failing' | 'degraded' | 'watch' | 'unknown' | 'muted';

/** A panel's alert badge (ALR-091). */
export interface Badge {
  readonly state: OverlayRuleState;
  /** `● Firing 2`: the worst state's glyph and name, and the rule count when more than one. */
  readonly text: string;
  readonly health: BadgeHealth;
  /** Firing and Firing·Silenced are filled. */
  readonly filled: boolean;
  /** Any link has drifted: the badge shows ≠. */
  readonly drifted: boolean;
  /** "Alerts: Firing, 2 rules[, query changed]". */
  readonly label: string;
}

/** The ALR-091 precedence: the first is the worst. */
export const RULE_STATE_ORDER: readonly OverlayRuleState[] = [
  'firing',
  'error',
  'nodata',
  'pending',
  'silenced',
  'maintenance',
  'paused',
  'normal',
];

const GLYPH: Readonly<Record<OverlayRuleState, string>> = {
  firing: '●',
  error: '✖',
  nodata: '⊘',
  pending: '◔',
  silenced: '● 🔇',
  maintenance: '🛠',
  paused: '⏸',
  normal: '○',
};

/** A state's glyph and name (product 07 Table 3.2). */
export function ruleStateText(s: OverlayRuleState): {
  readonly glyph: string;
  readonly name: string;
} {
  return { glyph: GLYPH[s], name: ta(`alerts.overlay.state.${s}`) };
}

/** SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch (Table 3.3). */
export function severityHealth(sev: string): 'failing' | 'degraded' | 'watch' {
  return sev === 'SEV1' ? 'failing' : sev === 'SEV4' ? 'watch' : 'degraded';
}

const sevRank = (sev: string): number => {
  const n = /^SEV([1-4])$/.exec(sev)?.[1];
  return n === undefined ? 5 : Number(n);
};

const stateRank = (s: OverlayRuleState): number => RULE_STATE_ORDER.indexOf(s);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The rules in display order: state, SEV1 to SEV4, title, uid. */
export function orderRules(rules: readonly PanelRule[]): PanelRule[] {
  return [...rules].sort(
    (a, b) =>
      stateRank(a.rule.state) - stateRank(b.rule.state) ||
      sevRank(a.rule.severity) - sevRank(b.rule.severity) ||
      cmp(a.rule.title, b.rule.title) ||
      cmp(a.rule.uid, b.rule.uid),
  );
}

/** The panel's badge; null without rules. */
export function panelBadge(rules: readonly PanelRule[]): Badge | null {
  const first = orderRules(rules)[0];
  if (first === undefined) return null;
  const state = first.rule.state;
  const { glyph, name } = ruleStateText(state);
  const n = rules.length;
  let health: BadgeHealth = 'muted';
  if (state === 'firing') {
    const worst = Math.min(
      ...rules.filter((r) => r.rule.state === 'firing').map((r) => sevRank(r.rule.severity)),
    );
    health = severityHealth(`SEV${String(worst)}`);
  } else if (state === 'error' || state === 'nodata') {
    health = 'unknown';
  }
  const drifted = rules.some((r) => r.panel.link.state === 'drifted');
  const count = n === 1 ? ta('alerts.overlay.rulesOne') : ta('alerts.overlay.rules', { n });
  return {
    state,
    text: `${glyph} ${name}${n > 1 ? ` ${String(n)}` : ''}`,
    health,
    filled: state === 'firing' || state === 'silenced',
    drifted,
    label: ta(drifted ? 'alerts.overlay.badgeDrifted' : 'alerts.overlay.badge', {
      state: name,
      count,
    }),
  };
}
