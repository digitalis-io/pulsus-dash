/**
 * A linked rule's state as the board shows it (ALR-091, product 07 Table 3.2): glyph and name,
 * the display order and the panel badge.
 */
import type { OverlayRuleState } from '../api/types';
import type { PanelRule } from './boardAlerts';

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

export function panelBadge(_rules: readonly PanelRule[]): Badge | null {
  return null;
}

/** A state's glyph and name (product 07 Table 3.2). */
export function ruleStateText(_s: OverlayRuleState): {
  readonly glyph: string;
  readonly name: string;
} {
  return { glyph: '', name: '' };
}

/** The rules in display order: state, SEV1 to SEV4, title, uid. */
export function orderRules(rules: readonly PanelRule[]): PanelRule[] {
  return [...rules];
}
