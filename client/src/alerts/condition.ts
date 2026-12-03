/** The draft condition as preview lines and a chip (#528 §3.3): a stub until the editor lands. */
import type { ThresholdLine, ThresholdState } from '../engine/api';
import type { DraftCondition, Severity } from './draft';

export function severityState(s: Severity): ThresholdState {
  void s;
  return 'watch';
}

export function previewThresholds(
  c: DraftCondition,
  sev: Severity,
  forDur: string,
): readonly ThresholdLine[] | undefined {
  void c;
  void sev;
  void forDur;
  return undefined;
}

export function conditionChip(c: DraftCondition, sev: Severity, forDur: string): string {
  void c;
  void sev;
  void forDur;
  return '';
}
