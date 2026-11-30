/**
 * A histogram bin as a hover item, a member list and an Inspector target (T21 §5, T21-015,
 * T25-011; #208 Part 2). `binHoverItem` is what the frame emits under the pointer or the keyboard
 * focus; `binMembers` scans the contributions in 8 ms steps (T21-016) for the series of drawn group
 * `group` with a value in the bin, and, for `other (n)`, its member groups with their counts in the
 * bin. `binTarget` is the `{type:'bin'}` target: one member section (the series, or an `other` bin's
 * member groups), each list's resolver id `binId` or `${binId}:groups`. `binResolver` answers the
 * full lists from the panel's cache for the current frame sequence only, so a refresh before
 * "+k more" reads as stale.
 */
import type { HistogramFrame, Labels } from '../../data/frames';
import type { HoverItem } from '../../engine/api';
import { formatValue, type Unit } from '../../i18n/format';
import { t } from '../../i18n/t';
import { MEMBERS_SHOWN, type MemberList, type MemberSection } from '../../inspector/members';
import { binLabels, binRangeText, cdf, ecdfAt } from './histogram';
import { checkStep, type Slicer } from './slice';

export type BinItem = Extract<HoverItem, { kind: 'bin' }>;

/** A bin's members: every series key (sorted), the series list, and `other`'s member groups. */
export interface BinMembers {
  readonly keys: readonly string[];
  readonly series: MemberList;
  /** An `other (n)` bin's member groups ("name: count"); null for any other bin. */
  readonly groups: MemberList | null;
}

/** The Inspector target of a bin (T21 §5 `BinInspectorTarget`; ADR-0045 additions marked). */
export interface BinInspectorTarget {
  readonly kind: 'bin';
  readonly panelId: string;
  readonly index: number;
  readonly from: number;
  readonly to: number;
  /** The last bin: [from, to] closed. */
  readonly closed: boolean;
  /** ADR-0045: the range as the axis shows it ("4 – 7", or "≈ x" collapsed). */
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
  /** ADR-0045: the panel's groupBy label, for "L: (no value)" on an absent group. */
  readonly groupBy: string | null;
  readonly count: number;
  readonly share: number;
  readonly groupShare: number;
  readonly cumulative: number | null;
  readonly countBasis: 'series' | 'samples';
  /** ADR-0045: the bin's series keys, sorted: the selection (T21-015). */
  readonly keys: readonly string[];
  readonly members: MemberSection;
  readonly binId: string;
  readonly query: { readonly lang: 'promql' | 'logql'; readonly expanded: string } | null;
}

/** CSR entries between two `checkStep` calls. */
const SCAN_STEP = 10_000;
const NONE: Unit = { kind: 'none' };

const codeUnitOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** `${panelId}:${frameSeq}:${group key or 'all'}:${index}` (T21 §5). */
export function binId(
  panelId: string,
  frameSeq: number,
  f: HistogramFrame,
  group: number,
  index: number,
): string {
  const g = f.groups[group];
  const key = g === undefined || g.key === 'all' ? 'all' : g.key;
  return `${panelId}:${String(frameSeq)}:${key}:${String(index)}`;
}

/** The source groups whose values draw as group `g` (its members). */
function membersOf(f: HistogramFrame, g: number): readonly number[] {
  return f.groups[g]?.members ?? [];
}

/**
 * The bin under the pointer or focus: its raw edges, count, shares and the cumulative share at
 * `to` of the curve drawn there (the panel's in stack mode, the group's in overlay; null without a
 * curve).
 */
export function binHoverItem(
  f: HistogramFrame,
  index: number,
  group: number,
  o: { readonly mode: 'stack' | 'overlay'; readonly cumulative: 'none' | 'cdf' | 'ecdf' },
): BinItem {
  const k = f.edges.length - 1;
  const count = f.counts[group * k + index] ?? 0;
  const drawable = f.coverage.drawable;
  const gDrawable = f.groups[group]?.drawable ?? 0;
  const to = f.edges[index + 1] ?? NaN;
  let cumulative: number | null = null;
  if (o.cumulative === 'cdf') {
    cumulative = cdf(f, o.mode === 'stack' ? null : group)[index] ?? null;
  } else if (o.cumulative === 'ecdf') {
    const all = f.sourceGroups.map((_, i) => i);
    cumulative = ecdfAt(f, o.mode === 'stack' ? all : membersOf(f, group), to);
  }
  return {
    kind: 'bin',
    index,
    group,
    from: f.edges[index] ?? NaN,
    to,
    count,
    share: drawable > 0 ? count / drawable : 0,
    groupShare: gDrawable > 0 ? count / gDrawable : 0,
    cumulative,
  };
}

/**
 * The series of drawn group `group` with a value in bin `index` and, for `other (n)`, its member
 * groups with their counts in the bin, in name order; scanned in 8 ms steps (T21-016).
 */
export async function binMembers(
  f: HistogramFrame,
  group: number,
  index: number,
  s: Slicer,
): Promise<BinMembers> {
  const { offsets, bins, counts } = f.contrib;
  const perSource = new Float64Array(f.sourceGroups.length);
  const found: { key: string; name: string; labels: Labels }[] = [];
  let start = s.now();
  let scanned = 0;
  for (let si = 0; si < f.series.length; si++) {
    const lo = offsets[si] ?? 0;
    const hi = offsets[si + 1] ?? lo;
    scanned += hi - lo;
    if (scanned >= SCAN_STEP) {
      scanned = 0;
      start = await checkStep(s, start);
    }
    const sr = f.series[si];
    if (sr === undefined || f.sourceGroups[sr.sourceGroup]?.drawnAs !== group) continue;
    for (let e = lo; e < hi; e++) {
      if (bins[e] !== index) continue;
      found.push({ key: sr.key, name: sr.name, labels: sr.labels });
      perSource[sr.sourceGroup] = (perSource[sr.sourceGroup] ?? 0) + (counts[e] ?? 0);
      break;
    }
  }
  found.sort((a, b) => codeUnitOrder(a.key, b.key));
  const series: MemberList = {
    texts: found.map((x) => x.name),
    members: [],
    labels: found.map((x) => x.labels),
  };
  let groups: MemberList | null = null;
  if (f.groups[group]?.key === 'other') {
    const texts: string[] = [];
    const labels: Labels[] = [];
    for (const m of membersOf(f, group)) {
      const n = perSource[m] ?? 0;
      const sg = f.sourceGroups[m];
      if (n <= 0 || sg === undefined) continue;
      texts.push(t('hist.member', { name: sg.name, count: formatValue(n, NONE) }));
      labels.push(sg.labels);
    }
    groups = { texts, members: [], labels };
  }
  return { keys: found.map((x) => x.key), series, groups };
}

/** A list's first `MEMBERS_SHOWN`, with a resolver id when it has more. */
function section(list: MemberList, panelId: string, runId: string): MemberSection {
  const count = list.texts.length;
  return {
    texts: {
      shown: list.texts.slice(0, MEMBERS_SHOWN),
      count,
      ...(list.labels === undefined ? {} : { labels: list.labels.slice(0, MEMBERS_SHOWN) }),
    },
    runs: null,
    resolve: count > MEMBERS_SHOWN ? { panelId, runId } : null,
    next: null,
  };
}

export function binTarget(
  f: HistogramFrame,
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
  const g = f.groups[item.group];
  const id = binId(o.panelId, o.frameSeq, f, item.group, item.index);
  const other = g?.key === 'other';
  let group: BinInspectorTarget['group'] = null;
  if (o.groupBy !== null && g !== undefined) {
    const sg = f.sourceGroups[g.members[0] ?? -1];
    group = other
      ? { other: true, key: 'other', name: g.name }
      : { other: false, key: g.key, name: g.name, labels: sg?.labels ?? {} };
  }
  const members =
    other && o.members.groups !== null
      ? section(o.members.groups, o.panelId, `${id}:groups`)
      : section(o.members.series, o.panelId, id);
  return {
    kind: 'bin',
    panelId: o.panelId,
    index: item.index,
    from: item.from,
    to: item.to,
    closed: item.index === f.edges.length - 2,
    range: binRangeText(f, binLabels(f.edges, o.unit), item.index),
    group,
    groupBy: o.groupBy,
    count: item.count,
    share: item.share,
    groupShare: item.groupShare,
    cumulative: item.cumulative,
    countBasis: f.countBasis,
    keys: o.members.keys,
    members,
    binId: id,
    query: o.query,
  };
}

/**
 * The panel's member resolver over `cache` (binId → members): a list for an id of `frameSeq`, its
 * member groups for `${binId}:groups`; null for another frame's id or an unknown one (T25-011).
 */
export function binResolver(
  frameSeq: number,
  cache: ReadonlyMap<string, BinMembers>,
): (runId: string) => MemberList | null {
  return (runId) => {
    const groups = runId.endsWith(':groups');
    const id = groups ? runId.slice(0, -':groups'.length) : runId;
    const parts = id.split(':');
    if (parts[parts.length - 3] !== String(frameSeq)) return null;
    const m = cache.get(id);
    if (m === undefined) return null;
    return groups ? m.groups : m.series;
  };
}
