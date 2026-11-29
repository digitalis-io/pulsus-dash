/** Stub (tests first): the histogram's bin hover item, members and Inspector target (#208 Part 2). */
import type { HistogramFrame, Labels } from '../../data/frames';
import type { HoverItem } from '../../engine/api';
import type { Unit } from '../../i18n/format';
import type { MemberList, MemberSection } from '../../inspector/members';
import type { Slicer } from './slice';

export type BinItem = Extract<HoverItem, { kind: 'bin' }>;

export interface BinMembers {
  readonly keys: readonly string[];
  readonly series: MemberList;
  readonly groups: MemberList | null;
}

export interface BinInspectorTarget {
  readonly kind: 'bin';
  readonly panelId: string;
  readonly index: number;
  readonly from: number;
  readonly to: number;
  readonly closed: boolean;
  readonly range: string;
  readonly group:
    | {
        readonly other: false;
        readonly key: string;
        readonly name: string;
        readonly labels: Labels;
      }
    | { readonly other: true; readonly key: 'other'; readonly name: string }
    | null;
  readonly groupBy: string | null;
  readonly count: number;
  readonly share: number;
  readonly groupShare: number;
  readonly cumulative: number | null;
  readonly countBasis: 'series' | 'samples';
  readonly keys: readonly string[];
  readonly members: MemberSection;
  readonly binId: string;
  readonly query: { readonly lang: 'promql' | 'logql'; readonly expanded: string } | null;
}

export function binId(
  _panelId: string,
  _frameSeq: number,
  _f: HistogramFrame,
  _group: number,
  _index: number,
): string {
  return '';
}

export function binHoverItem(
  _f: HistogramFrame,
  index: number,
  group: number,
  _o: { readonly mode: 'stack' | 'overlay'; readonly cumulative: 'none' | 'cdf' | 'ecdf' },
): BinItem {
  return {
    kind: 'bin',
    index,
    group,
    from: NaN,
    to: NaN,
    count: 0,
    share: 0,
    groupShare: 0,
    cumulative: null,
  };
}

const EMPTY: MemberList = { texts: [], members: [] };

export function binMembers(
  _f: HistogramFrame,
  _group: number,
  _index: number,
  _s: Slicer,
): Promise<BinMembers> {
  return Promise.resolve({ keys: [], series: EMPTY, groups: null });
}

export function binTarget(
  _f: HistogramFrame,
  item: BinItem,
  o: {
    readonly panelId: string;
    readonly frameSeq: number;
    readonly groupBy: string | null;
    readonly unit: Unit;
    readonly query: { readonly lang: 'promql' | 'logql'; readonly expanded: string } | null;
    readonly members: BinMembers;
  },
): BinInspectorTarget {
  return {
    kind: 'bin',
    panelId: o.panelId,
    index: item.index,
    from: item.from,
    to: item.to,
    closed: false,
    range: '',
    group: null,
    groupBy: o.groupBy,
    count: item.count,
    share: item.share,
    groupShare: item.groupShare,
    cumulative: item.cumulative,
    countBasis: 'samples',
    keys: [],
    members: {
      texts: { shown: [], count: 0 },
      runs: null,
      resolve: null,
      next: null,
    },
    binId: '',
    query: o.query,
  };
}

export function binResolver(
  _frameSeq: number,
  _cache: ReadonlyMap<string, BinMembers>,
): (runId: string) => MemberList | null {
  return () => null;
}
