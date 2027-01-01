/**
 * The core rule of a spec (#578 §3.1, T16-001): the TS twin of `rule.go`'s FromSpec. Links,
 * queries, labels, annotations, notify, vars, filters and fanOut are not read (ADR-0069 §6,
 * T16-030). An absent noData is ignore, an absent error policy alert, an absent keepFiringFor 0
 * and an absent damping false. A kind or condition the core does not evaluate is `unsupported`; any other
 * unusable rule `invalid`.
 */
import type { AlertRuleSpec, RuleCondition } from '../spec';
import {
  POLICIES,
  SEVERITIES,
  type CondType,
  type Condition,
  type CoreRule,
  type Kind,
  type Policy,
  type Severity,
} from './types';

/** The evaluation keys of AlertRuleSpec. */
export type CoreRuleSpec = Pick<
  AlertRuleSpec,
  | 'kind'
  | 'condition'
  | 'interval'
  | 'for'
  | 'keepFiringFor'
  | 'severity'
  | 'noData'
  | 'error'
  | 'damping'
>;

/** A rule the core does not evaluate (`unsupported`) or cannot use (`invalid`). */
export class CoreError extends Error {
  constructor(
    readonly code: 'unsupported' | 'invalid',
    msg: string,
  ) {
    super(msg);
    this.name = 'CoreError';
  }
}

/** The operators of each condition type (noData takes none). */
const COND_OPS: Readonly<Record<Exclude<CondType, 'noData' | 'sloBurn'>, readonly string[]>> = {
  threshold: ['above', 'below'],
  range: ['inside', 'outside'],
  change: ['increase', 'decrease'],
};

const invalid = (msg: string): CoreError => new CoreError('invalid', msg);

/** The core rule of `r`; throws a `CoreError`. */
export function fromSpec(r: CoreRuleSpec): CoreRule {
  let kind: Kind;
  switch (r.kind) {
    case 'threshold':
    case 'absence':
    case 'sloBurn':
      kind = r.kind;
      break;
    default:
      throw new CoreError('unsupported', `kind ${JSON.stringify(r.kind)}`);
  }
  const intervalMs = durationMs('interval', r.interval);
  const cond = condition(kind, r.condition, intervalMs);
  const forMs = durationMs('for', r.for);
  const keepFiringMs =
    r.keepFiringFor === undefined ? 0 : durationMs('keepFiringFor', r.keepFiringFor);
  const severity = SEVERITIES.find((s) => s === r.severity);
  if (severity === undefined) throw invalid(`severity ${JSON.stringify(r.severity)}`);
  return {
    kind,
    cond,
    intervalMs,
    forMs,
    keepFiringMs,
    severity: severity satisfies Severity,
    noDataAlert: noDataAlert(r.noData),
    error: policy(r.error),
    damping: r.damping === true,
  };
}

/** The condition of a rule of a supported kind; `intervalMs` is the rule's tick. */
function condition(kind: Kind, c: RuleCondition, intervalMs: number): Condition {
  if (c.type === 'anomaly') {
    throw new CoreError('unsupported', `condition ${JSON.stringify(c.type)}`);
  }
  if (kind === 'sloBurn' && c.type === 'sloBurn') return burnCondition(c, intervalMs);
  let t: CondType;
  if (
    kind === 'threshold' &&
    (c.type === 'threshold' || c.type === 'range' || c.type === 'change')
  ) {
    t = c.type;
  } else if (kind === 'absence' && c.type === 'noData') {
    t = c.type;
  } else {
    throw invalid(`condition ${JSON.stringify(c.type)} for kind ${JSON.stringify(kind)}`);
  }
  const out = { type: t, op: '', value: 0, low: 0, high: 0, by: 0, percent: false, overMs: 0 };
  if (t !== 'noData') {
    if (c.op === undefined || !COND_OPS[t].includes(c.op)) throw invalid(`condition ${t} op`);
    out.op = c.op;
  }
  const missing = (f: string): CoreError => invalid(`condition ${t} needs ${f}`);
  switch (t) {
    case 'threshold':
      if (c.value === undefined) throw missing('value');
      out.value = c.value;
      break;
    case 'range':
      if (c.low === undefined || c.high === undefined) throw missing('low and high');
      out.low = c.low;
      out.high = c.high;
      break;
    case 'change':
      if (c.by === undefined || c.byMode === undefined || c.over === undefined) {
        throw missing('by, byMode and over');
      }
      out.by = c.by;
      out.percent = c.byMode === 'percent';
      out.overMs = durationMs('condition.over', c.over);
      break;
    case 'noData':
      if (c.over === undefined) throw missing('over');
      out.overMs = durationMs('condition.over', c.over);
      break;
  }
  return out;
}

/**
 * An objective's error budget in units of 10⁻⁸: 100 000 000 − round(objective × 10⁶) (T16-041;
 * Go's `rulespec.BurnBudgetQ`). Math.round and Go's math.Round agree on non-negative values.
 */
export const burnBudgetQ = (objective: number): number =>
  100_000_000 - Math.round(objective * 1_000_000);

/** A factor in thousandths: round(factor × 1000) (Go's `rulespec.BurnFactorQ`). */
export const burnFactorQ = (factor: number): number => Math.round(factor * 1000);

/**
 * An SLO burn condition in integers (Go's `burnCondition`): the budget and each pair's windows in
 * ticks with its factor in thousandths. A pair off the tick grid, a factor out of range or one a
 * ratio of 1 cannot pass is invalid.
 */
function burnCondition(c: RuleCondition, intervalMs: number): Condition {
  const ws = c.windows ?? [];
  if (c.objective === undefined || ws.length === 0 || ws.length > 4) {
    throw invalid('condition sloBurn needs an objective and 1 to 4 windows');
  }
  const obj = c.objective;
  if (!(obj > 0 && obj <= 99.9999) || intervalMs <= 0) throw invalid('condition sloBurn objective');
  const budgetQ = burnBudgetQ(obj);
  const ticks = (d: string): number | null => {
    const ms = durationSeconds(d) * 1_000;
    return ms > 0 && ms % intervalMs === 0 && ms / intervalMs <= 10_000 ? ms / intervalMs : null;
  };
  const windows = ws.map((w) => {
    const longTicks = ticks(w.long);
    const shortTicks = ticks(w.short);
    const factorQ = burnFactorQ(w.factor);
    if (
      longTicks === null ||
      shortTicks === null ||
      shortTicks >= longTicks ||
      !(w.factor >= 0.001 && w.factor <= 1000) ||
      factorQ * budgetQ >= 100_000_000_000
    ) {
      throw invalid(`condition sloBurn window ${w.long}/${w.short}`);
    }
    return { longTicks, shortTicks, factorQ };
  });
  return {
    type: 'sloBurn',
    op: '',
    value: 0,
    low: 0,
    high: 0,
    by: 0,
    percent: false,
    overMs: 0,
    budgetQ,
    windows,
  };
}

/**
 * A spec duration in seconds, as Go's `rulespec.DurationSeconds`: the number before the unit,
 * times 60 (m), 3 600 (h) or 86 400 (d); any other unit is seconds; a number that does not read
 * is 0 ("0" is 0).
 */
export function durationSeconds(d: string): number {
  const digits = d.slice(0, -1);
  const n = /^[+-]?[0-9]+$/.test(digits) ? Number(digits) : 0;
  switch (d.slice(-1)) {
    case 'm':
      return n * 60;
    case 'h':
      return n * 3_600;
    case 'd':
      return n * 86_400;
    default:
      return n;
  }
}

/** A spec duration in ms; an absent or empty one is an invalid rule. */
function durationMs(field: string, d: string | undefined): number {
  if (d === undefined || d === '') throw invalid(`${field} missing`);
  return durationSeconds(d) * 1_000;
}

/** Whether missing data is an alert: `alert`; absent is ignore. */
function noDataAlert(v: string | undefined): boolean {
  if (v === undefined || v === 'ignore') return false;
  if (v !== 'alert') throw invalid(`noData ${JSON.stringify(v)}`);
  return true;
}

/** An optional Error policy; absent is alert. */
function policy(p: string | undefined): Policy {
  if (p === undefined) return 'alert';
  const v = POLICIES.find((x) => x === p);
  if (v === undefined) throw invalid(`error policy ${JSON.stringify(p)}`);
  return v;
}
