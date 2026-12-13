/**
 * The core rule of a spec (#578 §3.1, T16-001): the TS twin of `rule.go`'s FromSpec. Links,
 * queries, labels, annotations, notify, vars, filters and fanOut are not read (ADR-0069 §6,
 * T16-030). An absent noData or error policy is alert, an absent keepFiringFor 0 and an absent
 * damping false. A kind or condition the core does not evaluate is `unsupported`; any other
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
      kind = r.kind;
      break;
    default:
      throw new CoreError('unsupported', `kind ${JSON.stringify(r.kind)}`);
  }
  const cond = condition(kind, r.condition);
  const intervalMs = durationMs('interval', r.interval);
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
    noData: policy('noData', r.noData),
    error: policy('error', r.error),
    damping: r.damping === true,
  };
}

/** The condition of a rule of a supported kind. */
function condition(kind: Kind, c: RuleCondition): Condition {
  if (c.type === 'anomaly' || c.type === 'sloBurn') {
    throw new CoreError('unsupported', `condition ${JSON.stringify(c.type)}`);
  }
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

/** An optional NoData or Error policy; absent is alert. */
function policy(field: string, p: string | undefined): Policy {
  if (p === undefined) return 'alert';
  const v = POLICIES.find((x) => x === p);
  if (v === undefined) throw invalid(`${field} policy ${JSON.stringify(p)}`);
  return v;
}
