/** A linked rule's condition chip (ALR-092, #526 §4.3): severity, operator, value and `for`. */
import type { RuleCondition } from './spec';

export function ruleChip(
  _c: RuleCondition,
  _sev: string,
  _forDur: string,
  _fmt: (v: number) => string,
): string {
  return '';
}
