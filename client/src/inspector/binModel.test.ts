// unit:inspector-model (the bin target; #208 Part 2, T21-015, T25-003, T25-009, T25-011; T21 §10
// H14, H10, H20): the fixed sections of a bin, its pivots on the origin window and its chips.
import { describe, expect, it } from 'vitest';
import { selectionOf } from '../charts/inspectTarget';
import { count, histFrame, panelP, rep, series } from '../test/histKit';
import { P_ORIGIN, pEnv, pRequest } from '../test/inspectorKit';
import type { SeriesFrame } from '../data/frames';
import { binHoverItem, binMembers, binTarget } from '../vis/transforms/binTarget';
import { inspectorModel } from './model';
import { pivotWindow } from './pivots';
import type { InspectorTarget, Pivot } from './types';

const SL = { now: () => 0, signal: new AbortController().signal };
const NONE = { kind: 'none' } as const;
const ORIGIN = { ...P_ORIGIN, title: 'Latency', unit: NONE };

async function binOf(
  f: ReturnType<typeof histFrame>,
  index: number,
  group: number,
  groupBy: string | null,
): Promise<InspectorTarget> {
  const item = binHoverItem(f, index, group, { mode: 'stack', cumulative: 'none' });
  const members = await binMembers(f, group, index, SL);
  const target = binTarget(f, item, {
    panelId: 'p1',
    frameSeq: 1,
    groupBy,
    unit: NONE,
    query: { lang: 'promql', expanded: 'x' },
    members,
  });
  return { type: 'bin', target };
}

const chips = (p: readonly Pivot[]) => p.filter((x) => x.id === 'labelFilter');
const fact = (m: ReturnType<typeof inspectorModel>, label: string): string | undefined =>
  m.facts.find((f) => f.label === label)?.value;

describe('unit:inspector-model bin', () => {
  it('H14: "Bin 1 – 4", the count, its share and the series', async () => {
    const { input, frame } = panelP();
    const t = await binOf(frame, 0, 0, null);
    const req = pRequest({ origin: ORIGIN, target: t, selection: selectionOf(t) });
    const m = inspectorModel(req, pEnv());
    expect(m.heading).toBe('Latency');
    expect(m.subheading).toBe('Bin 1 – 4');
    expect(m.primary).toBe('4');
    expect(fact(m, 'Share')).toBe('66.7 %');
    expect(fact(m, 'Raw range')).toBe('1 – 4');
    expect(m.members?.texts.shown).toEqual(['{s="A"}', '{s="B"}']);
    expect(selectionOf(t)).toEqual({
      keys: input.map((s) => s.key).sort(),
      fromMs: null,
      toMs: null,
    });
    // No time axis: the pivots keep the origin window.
    expect(pivotWindow(t, ORIGIN.window)).toEqual(ORIGIN.window);
    expect(m.announce).toBe('Inspector: Latency, 4 in bin 1 – 4');
  });

  it('H20: a value "other" offers version=other; an absent group no filter; other none', async () => {
    const vs: SeriesFrame[] = [];
    vs.push(series({ version: 'other' }, rep(10, 1)));
    for (let i = 2; i <= 9; i++) vs.push(series({ version: `v${String(i)}` }, rep(11 - i, 1)));
    vs.push(series({ pod: 'x' }, [1]));
    const f = histFrame(vs, count(1, { groupBy: 'version' }));
    const t0 = await binOf(f, 0, 0, 'version');
    const m0 = inspectorModel(pRequest({ origin: ORIGIN, target: t0 }), pEnv());
    expect(m0.labels).toEqual([['version', 'other']]);
    expect(chips(m0.pivots).map((p) => p.label)).toEqual(['version=other']);
    const tOther = await binOf(f, 0, 7, 'version');
    const mo = inspectorModel(pRequest({ origin: ORIGIN, target: tOther }), pEnv());
    expect(mo.labels).toEqual([]);
    expect(chips(mo.pivots).every((p) => p.href === null)).toBe(true);
    expect(fact(mo, 'Group')).toBe('other (3)');

    const absent = histFrame(
      [series({ pod: 'a' }, [1, 2]), series({ version: 'v1' }, [1])],
      count(1, { groupBy: 'version' }),
    );
    const gi = absent.groups.findIndex((x) => x.name === 'version absent');
    const ta = await binOf(absent, 0, gi, 'version');
    const ma = inspectorModel(pRequest({ origin: ORIGIN, target: ta }), pEnv());
    expect(ma.labels).toEqual([['version', '(no value)']]);
    expect(chips(ma.pivots).every((p) => p.href === null)).toBe(true);
  });
});
