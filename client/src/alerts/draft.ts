/**
 * The rule editor's draft (#528 §3.2; ALR-099, ALR-100): what the editor holds while a rule is
 * written, its two-way mapping to `AlertRuleSpec`, and the checks that run before the spec is
 * built. Numbers stay text until `checkDraft` reads them (a blank threshold is an error, `0` a
 * value); members the editor does not edit (`vars`, `varAll`, `filters`, `fanOut`) are kept
 * verbatim; optional members are written only when they differ from their default or were in the
 * loaded spec (`present`), so a loaded rule saves back unchanged.
 */
import type { FieldError, QueryLang } from '../api/types';
import type { QueryRef } from '../boards/panelQueries';
import { parseNumber } from '../kit/Stepper';
import type { AlertRuleSpec, RuleCondition, RuleLink, RuleQuery } from './spec';

export type { QueryRef };
export type Severity = 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4';
export type Policy = 'alert' | 'ignore' | 'keepLast' | 'ok';
export type ConditionType = 'threshold' | 'range' | 'change' | 'noData' | 'sloBurn';
export type ByMode = 'absolute' | 'percent';
export type PresentKey = 'keepFiringFor' | 'noData' | 'error' | 'notify' | 'damping';

export const SEVERITIES: readonly Severity[] = ['SEV1', 'SEV2', 'SEV3', 'SEV4'];
export const POLICIES: readonly Policy[] = ['alert', 'ignore', 'keepLast', 'ok'];

/** A label or annotation row as typed. */
export interface Row {
  readonly name: string;
  readonly value: string;
  /**
   * A row a new rule starts with (Summary, Description, Runbook URL) that was never given a value:
   * not saved while its value is empty. A loaded row never has it, so a stored empty value stays.
   */
  readonly placeholder?: true;
  /**
   * Set when the row is made and never changed: a Summary, Description or Runbook URL row of a new
   * rule, or a loaded annotation with one of those names. A fixed row shows only its value; any
   * other row (a custom annotation named `summary` included) keeps its name field and Remove.
   */
  readonly fixed: boolean;
}

export interface DraftQuery {
  readonly ref: QueryRef;
  readonly kind: 'query' | 'expression';
  readonly text: string;
  readonly rate?: string;
  readonly planStepMs?: number;
  /** The data interval in ms (#888): written by a panel, kept by the editor. */
  readonly scrapeMs?: number;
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
  /** SLO burn: the objective in per cent, as typed. */
  readonly objective: string;
  readonly windows: readonly DraftBurnWindow[];
}

/** One SLO burn window pair as typed. */
export interface DraftBurnWindow {
  readonly long: string;
  readonly short: string;
  readonly factor: string;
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
  /** Missing data is an alert of its own (`noData: alert`). */
  readonly noDataAlert: boolean;
  readonly error: Policy;
  readonly notify: boolean;
  readonly damping: boolean;
  readonly labels: readonly Row[];
  readonly annotations: readonly Row[];
  readonly links: readonly RuleLink[];
  readonly keep: DraftKeep;
  readonly present: ReadonlySet<PresentKey>;
}

/**
 * What Explore's Create alert hands the editor in navigation state (§3.5). From the Inspector
 * (#527 §3.3) it carries the inspected series' labels (offered as "Only this series"), its
 * `entity_id` and a threshold over its visible values (the condition's value).
 */
export interface ExplorePrefill {
  readonly lang: QueryLang;
  readonly query: string;
  readonly rate?: 'on' | 'off';
  readonly filters?: readonly { readonly label: string; readonly value: string }[];
  readonly series?: { readonly labels: Readonly<Record<string, string>> };
  readonly entityId?: string;
  readonly threshold?: number;
  /** What the query leaves out, in a sentence. */
  readonly note?: string;
}

/** The owner team last saved in this browser (no teams until T10). */
export const OWNER_TEAM_KEY = 'pulsus-dash.alerts.ownerTeam';

/** The default comparison of each condition type. */
export const DEFAULT_OP: Readonly<Record<ConditionType, string>> = {
  threshold: 'above',
  range: 'outside',
  change: 'increase',
  noData: '',
  sloBurn: '',
};

/** The SLO burn presets (#684 §3.4): Page, the fast pairs; Ticket, the slow ones. */
export const BURN_PRESETS: Readonly<Record<'page' | 'ticket', readonly DraftBurnWindow[]>> = {
  page: [
    { long: '1h', short: '5m', factor: '14.4' },
    { long: '6h', short: '30m', factor: '6' },
  ],
  ticket: [
    { long: '1d', short: '2h', factor: '3' },
    { long: '3d', short: '6h', factor: '1' },
  ],
};

/** The objective an SLO burn condition starts with, in per cent. */
export const DEFAULT_OBJECTIVE = '99.9';

/** The most window pairs of an SLO burn condition. */
export const MAX_BURN_WINDOWS = 4;

/** The annotation rows a new rule starts with. */
export const DEFAULT_ANNOTATIONS: readonly string[] = ['summary', 'description', 'runbook_url'];

const EMPTY_CONDITION: DraftCondition = {
  type: 'threshold',
  ref: 'A',
  op: 'above',
  value: '',
  low: '',
  high: '',
  by: '',
  byMode: 'absolute',
  over: '10m',
  objective: '',
  windows: [],
};

/**
 * A new rule: query A in PromQL, above on A, every 1 m for 5 m, SEV3, the `alert` policies,
 * notifications on and the three annotation rows; `tenant` only when the route's is not the
 * organisation's default.
 */
export function emptyDraft(
  routeTenant: string,
  defaultTenant: string,
  ownerTeam: string,
): RuleDraft {
  return {
    title: '',
    ownerTeam,
    ...(routeTenant !== defaultTenant ? { tenant: routeTenant } : {}),
    lang: 'promql',
    queries: [{ ref: 'A', kind: 'query', text: '' }],
    condition: EMPTY_CONDITION,
    interval: '1m',
    for: '5m',
    keepFiringFor: '0',
    severity: 'SEV3',
    noDataAlert: false,
    error: 'alert',
    notify: true,
    damping: false,
    labels: [],
    annotations: DEFAULT_ANNOTATIONS.map((name) => ({
      name,
      value: '',
      placeholder: true,
      fixed: true,
    })),
    links: [],
    keep: {},
    present: new Set(),
  };
}

const isRef = (r: string | undefined): r is QueryRef =>
  r === 'A' || r === 'B' || r === 'C' || r === 'D';
const isSeverity = (s: string): s is Severity => (SEVERITIES as readonly string[]).includes(s);
const isPolicy = (s: string | undefined): s is Policy =>
  s !== undefined && (POLICIES as readonly string[]).includes(s);
const numText = (n: number | undefined): string => (n === undefined ? '' : String(n));
const rows = (
  m: Readonly<Record<string, string>> | undefined,
  fixedNames: readonly string[],
): Row[] =>
  Object.entries(m ?? {}).map(([name, value]) => ({
    name,
    value,
    fixed: fixedNames.includes(name),
  }));

function conditionOf(c: RuleCondition, fallbackRef: QueryRef): DraftCondition {
  const type: ConditionType =
    c.type === 'range' || c.type === 'change' || c.type === 'noData' || c.type === 'sloBurn'
      ? c.type
      : 'threshold';
  return {
    type,
    ref: isRef(c.ref) ? c.ref : fallbackRef,
    op: c.op ?? DEFAULT_OP[type],
    value: numText(c.value),
    low: numText(c.low),
    high: numText(c.high),
    by: numText(c.by),
    byMode: c.byMode === 'percent' ? 'percent' : 'absolute',
    over: c.over ?? EMPTY_CONDITION.over,
    objective: numText(c.objective),
    windows: (c.windows ?? []).map((w) => ({
      long: w.long,
      short: w.short,
      factor: String(w.factor),
    })),
  };
}

/** The draft of a stored spec; `specFromDraft` gives the spec back unchanged. */
export function draftFromSpec(s: AlertRuleSpec): RuleDraft {
  const present = new Set<PresentKey>();
  if (s.keepFiringFor !== undefined) present.add('keepFiringFor');
  if (s.noData !== undefined) present.add('noData');
  if (s.error !== undefined) present.add('error');
  if (s.notify !== undefined) present.add('notify');
  if (s.damping !== undefined) present.add('damping');
  const data = s.queries.find((q) => q.lang !== 'expression');
  const queries: DraftQuery[] = [];
  for (const q of s.queries) {
    if (!isRef(q.ref)) continue;
    queries.push({
      ref: q.ref,
      kind: q.lang === 'expression' ? 'expression' : 'query',
      text: q.text,
      ...(q.rate === undefined ? {} : { rate: q.rate }),
      ...(q.planStepMs === undefined ? {} : { planStepMs: q.planStepMs }),
      ...(q.scrapeMs === undefined ? {} : { scrapeMs: q.scrapeMs }),
    });
  }
  const keep: { -readonly [K in keyof DraftKeep]: DraftKeep[K] } = {};
  if (s.vars !== undefined) keep.vars = s.vars;
  if (s.varAll !== undefined) keep.varAll = s.varAll;
  if (s.filters !== undefined) keep.filters = s.filters;
  if (s.fanOut !== undefined) keep.fanOut = s.fanOut;
  return {
    title: s.title,
    ownerTeam: s.ownerTeam,
    ...(s.tenant === undefined ? {} : { tenant: s.tenant }),
    lang: data?.lang === 'logql' ? 'logql' : 'promql',
    queries,
    condition: conditionOf(s.condition, queries[0]?.ref ?? 'A'),
    interval: s.interval,
    for: s.for,
    keepFiringFor: s.keepFiringFor ?? '0',
    severity: isSeverity(s.severity) ? s.severity : 'SEV3',
    noDataAlert: s.noData === 'alert',
    error: isPolicy(s.error) ? s.error : 'alert',
    notify: s.notify ?? true,
    damping: s.damping ?? false,
    labels: rows(s.labels, []),
    annotations: rows(s.annotations, DEFAULT_ANNOTATIONS),
    links: s.links ?? [],
    keep,
    present,
  };
}

/**
 * Explore's query as ref A of `d` (§3.5): rate off is `rate: "off"`; the filters are kept; a
 * threshold (#527) is the condition's value.
 */
export function draftFromExplore(d: RuleDraft, p: ExplorePrefill): RuleDraft {
  const filters = p.filters ?? [];
  return {
    ...d,
    lang: p.lang,
    queries: [
      { ref: 'A', kind: 'query', text: p.query, ...(p.rate === 'off' ? { rate: 'off' } : {}) },
    ],
    condition: {
      ...d.condition,
      ref: 'A',
      ...(p.threshold === undefined ? {} : { value: String(p.threshold) }),
    },
    keep: filters.length === 0 ? d.keep : { ...d.keep, filters },
  };
}

const isStringMap = (v: unknown): v is Readonly<Record<string, string>> =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  Object.values(v).every((x) => typeof x === 'string');

/** Whether `v` is an `ExplorePrefill` (navigation state is anything a history entry held). */
export function isPrefill(v: unknown): v is ExplorePrefill {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  if ((p['lang'] !== 'promql' && p['lang'] !== 'logql') || typeof p['query'] !== 'string') {
    return false;
  }
  const series = p['series'];
  if (
    series !== undefined &&
    !(
      typeof series === 'object' &&
      series !== null &&
      isStringMap((series as { labels?: unknown }).labels)
    )
  ) {
    return false;
  }
  const entity = p['entityId'];
  const threshold = p['threshold'];
  return (
    (p['note'] === undefined || typeof p['note'] === 'string') &&
    (entity === undefined || typeof entity === 'string') &&
    (threshold === undefined || (typeof threshold === 'number' && Number.isFinite(threshold)))
  );
}

/** The condition members its type reads, as typed. */
const NUMBERS: Readonly<Record<ConditionType, readonly ('value' | 'low' | 'high' | 'by')[]>> = {
  threshold: ['value'],
  range: ['low', 'high'],
  change: ['by'],
  noData: [],
  sloBurn: [],
};

function rowErrors(list: 'labels' | 'annotations', rs: readonly Row[]): FieldError[] {
  const out: FieldError[] = [];
  const seen = new Set<string>();
  rs.forEach((r, i) => {
    const pointer = `/${list}/@${String(i)}`;
    if (r.name === '') {
      if (r.value !== '') out.push({ pointer, messageKey: 'alerts.row.nameRequired' });
      return;
    }
    if (emptyRow(r)) return;
    if (seen.has(r.name)) out.push({ pointer, messageKey: 'alerts.row.duplicate' });
    seen.add(r.name);
  });
  return out;
}

/** The problem of a number as typed: blank or not a number; null when it reads. */
function numberError(text: string, pointer: string): FieldError | null {
  const v = parseNumber(text);
  if (v === null) return { pointer, messageKey: 'alerts.number.required' };
  if (v === 'invalid') return { pointer, messageKey: 'alerts.number.invalid' };
  return null;
}

/**
 * The draft's own problems, before any spec is built (§3.2): each number its condition type
 * needs (blank → `alerts.number.required`, not a number → `alerts.number.invalid`; an SLO burn
 * condition's objective and each pair's factor), a row value without a name and a repeated row
 * name. Empty when the spec can be built.
 */
export function checkDraft(d: RuleDraft): FieldError[] {
  const out: FieldError[] = [];
  const c = d.condition;
  for (const f of NUMBERS[c.type]) {
    const e = numberError(c[f], `/condition/${f}`);
    if (e !== null) out.push(e);
  }
  if (c.type === 'sloBurn') {
    const e = numberError(c.objective, '/condition/objective');
    if (e !== null) out.push(e);
    c.windows.forEach((w, i) => {
      const fe = numberError(w.factor, `/condition/windows/${String(i)}/factor`);
      if (fe !== null) out.push(fe);
    });
  }
  return [...out, ...rowErrors('labels', d.labels), ...rowErrors('annotations', d.annotations)];
}

/** `parseNumber` of a text `checkDraft` accepted. */
function num(text: string): number {
  const v = parseNumber(text);
  return typeof v === 'number' ? v : NaN;
}

function conditionSpec(c: DraftCondition): RuleCondition {
  switch (c.type) {
    case 'threshold':
      return { type: 'threshold', ref: c.ref, op: c.op, value: num(c.value) };
    case 'range':
      return { type: 'range', ref: c.ref, op: c.op, low: num(c.low), high: num(c.high) };
    case 'change':
      return {
        type: 'change',
        ref: c.ref,
        op: c.op,
        by: num(c.by),
        byMode: c.byMode,
        over: c.over,
      };
    case 'noData':
      return { type: 'noData', ref: c.ref, over: c.over };
    case 'sloBurn':
      return {
        type: 'sloBurn',
        ref: c.ref,
        objective: num(c.objective),
        windows: c.windows.map((w) => ({ long: w.long, short: w.short, factor: num(w.factor) })),
      };
  }
}

/** An empty row: no name, or a placeholder still without a value. Never saved. */
const emptyRow = (r: Row): boolean => r.name === '' || (r.placeholder === true && r.value === '');

/** The rows as a map, the empty ones dropped (a loaded empty value is kept). */
function rowMap(rs: readonly Row[]): Record<string, string> | undefined {
  const kept = rs.filter((r) => !emptyRow(r));
  return kept.length === 0 ? undefined : Object.fromEntries(kept.map((r) => [r.name, r.value]));
}

/** The rule kind of each condition type. */
const KIND_OF: Readonly<Record<ConditionType, string>> = {
  threshold: 'threshold',
  range: 'threshold',
  change: 'threshold',
  noData: 'absence',
  sloBurn: 'sloBurn',
};

/** The spec of a draft `checkDraft` accepted (§3.2): only the members the draft sets. */
export function specFromDraft(d: RuleDraft): AlertRuleSpec {
  const queries: RuleQuery[] = d.queries.map((q) => ({
    ref: q.ref,
    lang: q.kind === 'expression' ? 'expression' : d.lang,
    text: q.text,
    ...(q.rate === undefined ? {} : { rate: q.rate }),
    ...(q.planStepMs === undefined ? {} : { planStepMs: q.planStepMs }),
    ...(q.scrapeMs === undefined ? {} : { scrapeMs: q.scrapeMs }),
  }));
  const has = (k: PresentKey, isDefault: boolean): boolean => !isDefault || d.present.has(k);
  const labels = rowMap(d.labels);
  const annotations = rowMap(d.annotations);
  return {
    title: d.title,
    ownerTeam: d.ownerTeam,
    ...(d.tenant === undefined ? {} : { tenant: d.tenant }),
    kind: KIND_OF[d.condition.type],
    queries,
    condition: conditionSpec(d.condition),
    interval: d.interval,
    for: d.for,
    ...(has('keepFiringFor', d.keepFiringFor === '0') ? { keepFiringFor: d.keepFiringFor } : {}),
    severity: d.severity,
    ...(has('noData', !d.noDataAlert) ? { noData: d.noDataAlert ? 'alert' : 'ignore' } : {}),
    ...(has('error', d.error === 'alert') ? { error: d.error } : {}),
    ...(has('notify', d.notify) ? { notify: d.notify } : {}),
    ...(has('damping', !d.damping) ? { damping: d.damping } : {}),
    ...(labels === undefined ? {} : { labels }),
    ...(annotations === undefined ? {} : { annotations }),
    ...d.keep,
    ...(d.links.length === 0 ? {} : { links: d.links }),
  };
}

/** A canonical text of `v`: object keys sorted, sets as sorted arrays. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (x instanceof Set) return [...(x as Set<string>)].sort();
    if (x !== null && typeof x === 'object' && !Array.isArray(x)) {
      return Object.fromEntries(
        Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
      );
    }
    return x;
  });
}

/** The draft as it compares: its spec when it builds one, else the draft without empty rows. */
function comparable(d: RuleDraft): string {
  if (checkDraft(d).length === 0) return stable(specFromDraft(d));
  // A nameless row with a value is typed input, so it counts (review r2 New 2).
  const drop = (rs: readonly Row[]) =>
    rs
      .filter((r) => !emptyRow(r) || (r.name === '' && r.value !== ''))
      .map((r) => ({ name: r.name, value: r.value }));
  return stable({ ...d, labels: drop(d.labels), annotations: drop(d.annotations) });
}

/** Whether `d` would save something other than `base` (unsaved changes). */
export function isDirty(d: RuleDraft, base: RuleDraft): boolean {
  return comparable(d) !== comparable(base);
}
