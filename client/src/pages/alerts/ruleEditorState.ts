/**
 * The rule editor's helpers (#528 §4, #627 §4.2): the navigation state a create hands the saved
 * rule's page, an outcome-unknown create, the client's checks, the run texts of a draft and the
 * owner team remembered in this browser.
 */
import {
  checkDraft,
  isPrefill,
  OWNER_TEAM_KEY,
  specFromDraft,
  type ExplorePrefill,
  type RuleDraft,
} from '../../alerts/draft';
import { checkRuleSpec, type AlertRuleSpec } from '../../alerts/spec';
import { canonicalJson } from '../../boards/spec';
import type { FieldError } from '../../api/types';

/** What a create or a pin hands the next page in navigation state. */
export interface EditorNavState {
  readonly prefill?: ExplorePrefill;
  readonly saved?: number;
  /** The create was Save paused (#627 §4.2). */
  readonly paused?: true;
}

export function navState(v: unknown): EditorNavState {
  if (typeof v !== 'object' || v === null) return {};
  const s = v as Record<string, unknown>;
  return {
    ...(isPrefill(s['prefill']) ? { prefill: s['prefill'] } : {}),
    ...(typeof s['saved'] === 'number' ? { saved: s['saved'] } : {}),
    ...(s['paused'] === true ? { paused: true as const } : {}),
  };
}

/** A create whose outcome is unknown: when it was sent, its title, and whether it was paused. */
export interface Uncertain {
  readonly attemptAt: number;
  readonly title: string;
  readonly paused: boolean;
}

/** The client's checks: the draft's, then the spec's (§3.2, §4.4). */
export function clientChecks(d: RuleDraft): FieldError[] {
  const own = checkDraft(d);
  return own.length > 0 ? own : checkRuleSpec(specFromDraft(d));
}

export const textsOf = (d: RuleDraft): Record<string, string> =>
  Object.fromEntries(d.queries.map((q) => [q.ref, q.text]));

export function ownerTeamStored(): string {
  try {
    return localStorage.getItem(OWNER_TEAM_KEY) ?? '';
  } catch {
    return '';
  }
}

/** Whether two specs differ in nothing but their links (review r3 #2). */
export function sameButLinks(a: AlertRuleSpec, b: AlertRuleSpec): boolean {
  return canonicalJson({ ...a, links: [] }) === canonicalJson({ ...b, links: [] });
}
