/** Multi-query panels: one outcome from every ref's run (#204). Stub: implemented with the change. */
import type { PanelOutcome } from './panelRun';
import type { QueryRef } from './panelQueries';
import type { PanelRun } from './usePanelRun';

export interface MergePart {
  readonly ref: QueryRef;
  readonly legendFormat: string | null;
  readonly outcome: PanelOutcome;
}

export interface RunPart {
  readonly ref: QueryRef;
  readonly legendFormat: string | null;
  readonly run: PanelRun;
  readonly blank: boolean;
}

export function refKey(_ref: QueryRef, key: string): string {
  return key;
}

export function mergeOutcomes(
  parts: readonly MergePart[],
  _panelLegend: string | null,
): PanelOutcome {
  const first = parts[0];
  if (first === undefined) throw new Error('mergeOutcomes: no parts');
  return first.outcome;
}

export function mergeRuns(parts: readonly RunPart[], _panelLegend: string | null): PanelRun {
  const first = parts[0];
  if (first === undefined) throw new Error('mergeRuns: no parts');
  return first.run;
}
