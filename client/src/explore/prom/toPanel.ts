import type { LabelFilter } from '../../api/types';
import type { NewPanel } from '../../boards/addPanel';
import type { RankBy } from '../../boards/rank';
import type { PlannedQuery } from '../../data/decode';
import type { ExploreResult, VisKind, VisParam } from '../../vis/autovis';
import type { PanelUnits } from '../../vis/units';
import type { SortState } from '../seriesRows';

export interface Seen {
  readonly text: string;
  readonly filters: readonly LabelFilter[];
  readonly rate: boolean;
  readonly vis: VisParam;
  readonly rank: RankBy;
  readonly sort: SortState;
  readonly drawn: {
    readonly planned: Pick<PlannedQuery, 'rateApplied' | 'rateCandidate'>;
    readonly result: ExploreResult;
    readonly vis: VisKind | null;
    readonly units: PanelUnits;
  } | null;
}

export function withFilters(text: string, _filters: readonly LabelFilter[]): string | null {
  return text;
}

export function panelOf(s: Seen): NewPanel | null {
  return { title: '', query: { lang: 'promql', text: s.text }, vis: { kind: 'auto' } };
}
