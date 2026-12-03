/**
 * The rule editor's draft (#528 §3.2): a stub until the editor lands.
 */
import type { FieldError, QueryLang } from '../api/types';
import type { QueryRef } from '../boards/panelQueries';
import type { AlertRuleSpec, RuleLink } from './spec';

export type { QueryRef };
export type Severity = 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';
export type Policy = 'alert' | 'ignore' | 'keepLast' | 'ok';
export type ConditionType = 'threshold' | 'range' | 'change' | 'noData';
export type ByMode = 'absolute' | 'percent';
export type PresentKey = 'keepFiringFor' | 'noData' | 'error' | 'notify' | 'damping';

/** A label or annotation row as typed. */
export interface Row {
  readonly name: string;
  readonly value: string;
}

export interface DraftQuery {
  readonly ref: QueryRef;
  readonly kind: 'query' | 'expression';
  readonly text: string;
  readonly rate?: string;
  readonly planStepMs?: number;
}

/** The condition as typed: numbers are text until `checkDraft` reads them. */
export interface DraftCondition {
  readonly type: ConditionType;
  readonly ref: QueryRef;
  readonly op: string;
  readonly value: string;
  readonly low: string;
  readonly high: string;
  readonly by: string;
  readonly byMode: ByMode;
  readonly over: string;
}

export type DraftKeep = Pick<AlertRuleSpec, 'vars' | 'varAll' | 'filters' | 'fanOut'>;

export interface RuleDraft {
  readonly title: string;
  readonly ownerTeam: string;
  /** Absent: the organisation's default binding. */
  readonly tenant?: string;
  readonly lang: QueryLang;
  readonly queries: readonly DraftQuery[];
  readonly condition: DraftCondition;
  readonly interval: string;
  readonly for: string;
  readonly keepFiringFor: string;
  readonly severity: Severity;
  readonly noData: Policy;
  readonly error: Policy;
  readonly notify: boolean;
  readonly damping: boolean;
  readonly labels: readonly Row[];
  readonly annotations: readonly Row[];
  readonly links: readonly RuleLink[];
  readonly keep: DraftKeep;
  readonly present: ReadonlySet<PresentKey>;
}

export interface ExplorePrefill {
  readonly lang: QueryLang;
  readonly query: string;
  readonly rate?: 'on' | 'off';
  readonly filters?: readonly { readonly label: string; readonly value: string }[];
}

export const OWNER_TEAM_KEY = 'pulsus-dash.alerts.ownerTeam';

/** The stub's draft: nothing filled in. */
const STUB: RuleDraft = {
  title: '',
  ownerTeam: '',
  lang: 'promql',
  queries: [],
  condition: {
    type: 'threshold',
    ref: 'A',
    op: '',
    value: '',
    low: '',
    high: '',
    by: '',
    byMode: 'absolute',
    over: '',
  },
  interval: '',
  for: '',
  keepFiringFor: '',
  severity: 'SEV4',
  noData: 'alert',
  error: 'alert',
  notify: false,
  damping: false,
  labels: [],
  annotations: [],
  links: [],
  keep: {},
  present: new Set(),
};

export function emptyDraft(
  routeTenant: string,
  defaultTenant: string,
  ownerTeam: string,
): RuleDraft {
  void routeTenant;
  void defaultTenant;
  void ownerTeam;
  return STUB;
}

export function draftFromSpec(s: AlertRuleSpec): RuleDraft {
  void s;
  return STUB;
}

export function isDirty(d: RuleDraft, base: RuleDraft): boolean {
  void d;
  void base;
  return false;
}

export function draftFromExplore(d: RuleDraft, p: ExplorePrefill): RuleDraft {
  void p;
  return d;
}

export function checkDraft(d: RuleDraft): FieldError[] {
  void d;
  return [];
}

export function specFromDraft(d: RuleDraft): AlertRuleSpec {
  void d;
  return {
    title: '',
    ownerTeam: '',
    kind: '',
    queries: [],
    condition: { type: '' },
    interval: '',
    for: '',
    severity: '',
  };
}
