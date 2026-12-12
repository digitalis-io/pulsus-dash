/** The core rule of a spec (#578 §3.1): the TS twin of `rule.go`'s FromSpec. */
import type { AlertRuleSpec } from '../spec';
import type { CoreRule } from './types';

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

/** The core rule of `r`. */
export function fromSpec(_r: CoreRuleSpec): CoreRule {
  return STUB_RULE;
}

const STUB_RULE: CoreRule = {
  kind: 'threshold',
  cond: {
    type: 'threshold',
    op: 'above',
    value: 0,
    low: 0,
    high: 0,
    by: 0,
    percent: false,
    overMs: 0,
  },
  intervalMs: 0,
  forMs: 0,
  keepFiringMs: 0,
  severity: 'SEV1',
  noData: 'alert',
  error: 'alert',
  damping: false,
};
