// unit:inspector-model (the bin target; #208 Part 2, T21-015, T25-011; T21 §10 H10, H14, H20).
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../../data/frames';
import { count, histFrame, opt, panelP, rep, series } from '../../test/histKit';
import type { Slicer } from './slice';
import { binHoverItem, binId, binMembers, binResolver, binTarget } from './binTarget';

const SL: Slicer = { now: () => 0, signal: new AbortController().signal };
const Q = { lang: 'promql', expanded: 'rate(x[5m])' } as const;
const NONE = { kind: 'none' } as const;

/** H9: v1…v9 with drawable 10…2, plus one series without `version` (1 value). */
function versions(first = 'v1'): SeriesFrame[] {
  const out: SeriesFrame[] = [];
  for (let i = 1; i <= 9; i++) {
    out.push(series({ version: i === 1 ? first : `v${String(i)}` }, rep(11 - i, 1)));
  }
  out.push(series({ pod: 'x' }, [1]));
  return out;
}

async function target(
  f: ReturnType<typeof histFrame>,
  index: number,
  group: number,
  groupBy: string | null,
) {
  const item = binHoverItem(f, index, group, { mode: 'stack', cumulative: 'none' });
  const members = await binMembers(f, group, index, SL);
  return {
    item,
    members,
    target: binTarget(f, item, {
      panelId: 'p1',
      frameSeq: 3,
      groupBy,
      unit: NONE,
      query: Q,
      members,
    }),
  };
}

describe('unit:inspector-model bin target', () => {
  it('H14: bin 0 of P holds A and B; bin 2 only B', async () => {
    const { input, frame } = panelP();
    const [A, B] = input;
    const a = await target(frame, 0, 0, null);
    expect(a.item).toEqual({
      kind: 'bin',
      index: 0,
      group: 0,
      from: 1,
      to: 4,
      count: 4,
      share: 4 / 6,
      groupShare: 4 / 6,
      cumulative: null,
    });
    expect(a.target).toMatchObject({
      kind: 'bin',
      panelId: 'p1',
      index: 0,
      from: 1,
      to: 4,
      closed: false,
      range: '1 – 4',
      group: null,
      count: 4,
      countBasis: 'samples',
      binId: 'p1:3:all:0',
      query: Q,
    });
    expect(a.target.keys).toEqual([A?.key, B?.key].sort());
    expect(a.target.members.texts.shown).toEqual(['{s="A"}', '{s="B"}']);
    expect(a.target.members.texts.labels).toEqual([{ s: 'A' }, { s: 'B' }]);
    expect(a.target.members.resolve).toBeNull();
    const c = await target(frame, 2, 0, null);
    expect(c.target.keys).toEqual([B?.key]);
    expect(c.target.closed).toBe(true);
    expect(c.target.range).toBe('7 – 10');
  });

  it('H10: an other bin lists its member groups with their counts', async () => {
    const f = histFrame(versions(), count(1, { groupBy: 'version' }));
    const { target: t } = await target(f, 0, 7, 'version');
    expect(t.group).toEqual({ other: true, key: 'other', name: 'other (3)' });
    expect(t.count).toBe(6);
    expect(t.members.texts.shown).toEqual(['v8: 3', 'v9: 2', 'version absent: 1']);
    expect(t.members.texts.labels).toEqual([{ version: 'v8' }, { version: 'v9' }, {}]);
    expect(t.binId).toBe('p1:3:other:0');
  });

  it('H20: a value "other" and an absent group keep raw labels', async () => {
    const f = histFrame(versions('other'), count(1, { groupBy: 'version' }));
    const t0 = (await target(f, 0, 0, 'version')).target;
    expect(t0.group).toEqual({
      other: false,
      key: f.groups[0]?.key,
      name: '"other"',
      labels: { version: 'other' },
    });
    const absent = histFrame(
      [series({ pod: 'a' }, [1, 2]), series({ version: 'v1' }, [1])],
      count(1, { groupBy: 'version' }),
    );
    const gi = absent.groups.findIndex((x) => x.name === 'version absent');
    const ta = (await target(absent, 0, gi, 'version')).target;
    expect(ta.group).toMatchObject({ other: false, name: 'version absent', labels: {} });
    expect(ta.groupBy).toBe('version');
  });

  it('H20: 10 series show 8 and resolve to 10; 12 member groups resolve on :groups', async () => {
    const pods: SeriesFrame[] = [];
    for (let i = 0; i < 10; i++) pods.push(series({ app: 'a', pod: `p${String(i)}` }, [1]));
    const f = histFrame(pods, count(1, { groupBy: 'app' }));
    const { target: t, members } = await target(f, 0, 0, 'app');
    expect(t.members.texts.shown).toHaveLength(8);
    expect(t.members.texts.count).toBe(10);
    expect(t.members.runs).toBeNull();
    expect(t.members.resolve).toEqual({ panelId: 'p1', runId: t.binId });
    const cache = new Map([[t.binId, members]]);
    const r = binResolver(3, cache);
    expect(r(t.binId)?.texts).toHaveLength(10);
    expect(r(t.binId)?.labels?.[9]).toEqual({ app: 'a', pod: 'p9' });
    // A refresh: the frame sequence moved on, so the resolver answers null (T25 stale text).
    expect(binResolver(4, cache)(t.binId)).toBeNull();

    const many: SeriesFrame[] = [];
    for (let i = 1; i <= 7; i++) many.push(series({ v: `big${String(i)}` }, rep(30, 1)));
    for (let i = 0; i < 12; i++) many.push(series({ v: `s${String(i).padStart(2, '0')}` }, [1]));
    const fo = histFrame(many, count(1, { groupBy: 'v' }));
    const o = await target(fo, 0, 7, 'v');
    expect(o.target.members.texts.shown).toHaveLength(8);
    expect(o.target.members.texts.count).toBe(12);
    expect(o.target.members.resolve).toEqual({ panelId: 'p1', runId: `${o.target.binId}:groups` });
    const ro = binResolver(3, new Map([[o.target.binId, o.members]]));
    expect(ro(`${o.target.binId}:groups`)?.texts).toHaveLength(12);
    expect(ro(`${o.target.binId}:groups`)?.labels?.[0]).toEqual({ v: 's00' });
  });

  it('binId names the group key, or all without groupBy', () => {
    const f = histFrame([series({ g: 'A' }, [1, 2])], opt({ groupBy: 'g' }));
    expect(binId('p', 1, f, 0, 2)).toBe(`p:1:${f.groups[0]?.key ?? ''}:2`);
  });
});
