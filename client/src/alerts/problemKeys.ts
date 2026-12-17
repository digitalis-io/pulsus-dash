/**
 * The problem series of a rule on a panel (T27-009, #526 §4.3): the displayed series whose source
 * ref (the run's merge mapping, `displayedSource`) is the rule's ref and whose raw series key is one
 * of the rule's problem keys. Without a ref there are none, and no other ref is tried.
 */
import { displayedSource } from '../boards/mergeRuns';
import type { PanelOutcome } from '../boards/panelRun';
import { ruleRef, type ProblemsOf } from './overlays';

export function problemSeriesKeys(
  outcome: PanelOutcome,
  ref: string | null,
  raw: ReadonlySet<string>,
): string[] {
  if (ref === null || raw.size === 0 || outcome.result.kind !== 'series') return [];
  const keys: string[] = [];
  for (const s of outcome.result.series) {
    const src = displayedSource(outcome, s.key);
    if (src.ref === ref && raw.has(src.raw)) keys.push(s.key);
  }
  return keys;
}

/**
 * A board panel's `problemsOf` (T27-009 (c)): the run's displayed keys of each rule's ref. Here,
 * not in `overlays.ts`, so Explore's model does not load the merge (#647).
 */
export function outcomeProblems(outcome: PanelOutcome): ProblemsOf {
  return (rule) => problemSeriesKeys(outcome, ruleRef(rule), new Set(rule.problemKeys));
}
