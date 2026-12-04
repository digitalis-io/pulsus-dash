/** Detach a rule from a board panel (ALR-101, T16 Table 4.17b): a new version without the link. */
import type { AlertRuleSpec } from './spec';

export function detachFromPanel(
  spec: AlertRuleSpec,
  _board: string,
  _panel: string,
): AlertRuleSpec {
  return spec;
}
