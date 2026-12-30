/**
 * The Inspector target of a state timeline segment (T21-009, T25 §5) and the panel's complete
 * member lists (T25-011): the Inspector's "+k more" resolves a run id through the panel's resolver,
 * which knows only the ids its own inspects named (so ids stay unique per panel, F17).
 */
import type { SeriesFrame } from '../data/frames';
import type { HoverItem, RunMemberList } from '../engine/api';
import type { MemberList } from '../inspector/members';
import type { InspectorTarget } from '../inspector/types';
import { shownSeriesName, type SeriesNames } from '../vis/legendFormat';

export type SegmentItem = Extract<HoverItem, { kind: 'segment' }>;

/** The `stateRun` target of `item`; `query` is filled from the origin when the inspect is made. */
export function stateTarget(
  series: readonly SeriesFrame[],
  item: SegmentItem,
  panelId: string,
  names: SeriesNames | null,
): InspectorTarget {
  const s = series.find((x) => x.key === item.key);
  const labels = s?.labels ?? {};
  return {
    type: 'stateRun',
    target: {
      kind: 'stateRun',
      panelId,
      seriesKey: item.key,
      labels,
      name: names?.get(item.key) ?? s?.name ?? shownSeriesName(labels),
      query: null,
      atMs: item.atMs,
      selected: item.part,
      displayed: item.displayed,
      reason: item.reason,
      run: item.run,
      parts: item.parts,
    },
  };
}

/** The most run ids a panel remembers for "+k more" (the latest inspects). */
const REMEMBERED = 32;

/**
 * One panel's member lists by run id (T25-011): `remember` on each inspect, `resolve` for the
 * Inspector; the oldest ids go first beyond `REMEMBERED`.
 */
export class StateMembers {
  private readonly lists = new Map<string, RunMemberList>();

  remember(item: SegmentItem): void {
    const id = item.displayed.runId;
    this.lists.delete(id);
    this.lists.set(id, item.lists);
    while (this.lists.size > REMEMBERED) {
      const first = this.lists.keys().next();
      if (first.done === true) break;
      this.lists.delete(first.value);
    }
  }

  resolve(runId: string): MemberList | null {
    const l = this.lists.get(runId);
    return l === undefined ? null : { texts: [...l.texts], members: [...l.members] };
  }
}
