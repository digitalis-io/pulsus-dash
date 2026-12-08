/**
 * Detach a rule from a board panel (ALR-101, T16 Table 4.17b): the spec of the rule's next version,
 * without that board panel's link; every other link is kept, and `links` is left out when none
 * remains. The given spec is not changed.
 */
import type { AlertRuleSpec } from './spec';

export function detachFromPanel(spec: AlertRuleSpec, board: string, panel: string): AlertRuleSpec {
  const links = (spec.links ?? []).filter((l) => !(l.board === board && l.panel === panel));
  const out: { -readonly [K in keyof AlertRuleSpec]: AlertRuleSpec[K] } = { ...spec };
  if (links.length === 0) delete out.links;
  else out.links = links;
  return out;
}
