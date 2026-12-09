/** Alert drafts from a board panel (#527 §3.3). Stub until the implementation lands. */
import type { DataPanelSpec, VarValue } from '../api/types';
import type { QueryRef } from '../boards/panelQueries';
import type { RuleDraft } from './draft';
import type { AlertSeed } from './seed';
import type { AlertRuleSpec } from './spec';

export type AddAlertBlock = 'unsaved' | 'logs' | 'variables';

export interface PanelSource {
  readonly board: { readonly uid: string; readonly title: string; readonly version: number };
  readonly panel: DataPanelSpec;
  readonly stepMs: number | null;
  readonly vars: ReadonlyMap<string, VarValue>;
  readonly filters: readonly { readonly label: string; readonly value: string }[];
}

export interface PromoteRow {
  readonly value: number;
  readonly state: 'watch' | 'degraded' | 'failing';
  readonly label: string;
  readonly direction: 'above' | 'below';
  readonly checked: boolean;
}

export function addAlertBlock(
  _panel: DataPanelSpec,
  _saved: DataPanelSpec | null,
  _vars: ReadonlyMap<string, VarValue>,
): AddAlertBlock | null {
  return null;
}

export function defaultConditionRef(_panel: DataPanelSpec): QueryRef {
  return 'A';
}

export function suggestThreshold(
  _values: readonly number[],
  _op: 'above' | 'below',
): number | null {
  return null;
}

export function ruleVarsOf(
  _texts: readonly string[],
  _vars: ReadonlyMap<string, VarValue>,
): Pick<AlertRuleSpec, 'vars' | 'varAll'> {
  return {};
}

export function draftFromPanel(base: RuleDraft, _src: PanelSource, _seed: AlertSeed): RuleDraft {
  return base;
}

export function linkedSpec(_d: RuleDraft, _src: PanelSource): AlertRuleSpec {
  return {
    title: '',
    ownerTeam: '',
    kind: 'threshold',
    queries: [],
    condition: { type: '' },
    interval: '',
    for: '',
    severity: '',
  };
}

export function promoteRows(_panel: DataPanelSpec): PromoteRow[] {
  return [];
}

export function promoteSpecs(
  _base: RuleDraft,
  _src: PanelSource,
  _ref: QueryRef,
  _for: string,
  _rows: readonly PromoteRow[],
  _format: (v: number) => string,
): AlertRuleSpec[] {
  return [];
}
