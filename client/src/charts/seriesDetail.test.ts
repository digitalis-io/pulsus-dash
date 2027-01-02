/** unit:tooltip-single (T27-016): what the tooltip says of its one series. */
import { describe, expect, it } from 'vitest';
import { seriesName } from '../data/frames';
import type { FrameData, HoverRow } from '../engine/api';
import { cutMiddle, labelsThatFit, otherTime, seriesDetail } from './seriesDetail';

type Labels = Readonly<Record<string, string>>;
const dataOf = (...all: Labels[]): FrameData => ({
  kind: 'series',
  series: all.map((labels, i) => ({
    key: String(i),
    labels,
    timestamps: new Float64Array([0]),
    values: new Float64Array([1]),
  })),
});
const row = (key: string, name: string): HoverRow => ({ key, name, colourIndex: 0, value: 1 });
const said = (data: FrameData, r: HoverRow): string[] =>
  seriesDetail(data, r).labels.map((l) => `${l.isOwn ? '+' : ' '}${l.name}=${l.value}`);

describe('unit:tooltip-single seriesDetail', () => {
  it('the labels that tell the series apart first, the pod before the others, then what all share', () => {
    const shared = { __name__: 'cpu', cluster: 'c1', namespace: 'shop' };
    const a = { ...shared, app: 'cart', pod: 'cart-0' };
    const data = dataOf(a, { ...shared, app: 'pay', pod: 'pay-0' });
    const r = row('0', seriesName(a));
    expect(said(data, r)).toEqual([
      '+pod=cart-0',
      '+app=cart',
      ' metric=cpu',
      ' namespace=shop',
      ' cluster=c1',
    ]);
    expect(seriesDetail(data, r).head).toBe('');
  });

  it('a long id and image last, without their middle; a short id in its place', () => {
    const id = `/kubepods.slice/${'x'.repeat(60)}.scope`;
    const a = { id, pod: 'a', zone: 'z' };
    const data = dataOf(a, { ...a, id: '/other', pod: 'b' });
    const names = seriesDetail(data, row('0', seriesName(a))).labels;
    expect(names.map((l) => l.name)).toEqual(['pod', 'zone', 'id']);
    expect(names[2]?.value).toHaveLength(40);
    expect(names[2]?.value).toMatch(/^\/kubepods.*….*\.scope$/);
    const b = { id: '7', zone: 'z' };
    expect(said(dataOf(b, { id: '8', zone: 'z' }), row('0', seriesName(b)))).toEqual([
      '+id=7',
      ' zone=z',
    ]);
  });

  it('a series alone has no quiet labels', () => {
    const a = { job: 'api', zone: 'z' };
    expect(said(dataOf(a), row('0', seriesName(a)))).toEqual(['+job=api', '+zone=z']);
  });

  it('the head: the letter and the metric of several queries, how much earlier, another metric', () => {
    const a = { __name__: 'up', job: 'x' };
    const data = dataOf(a, { __name__: 'down', job: 'x' });
    const head = (name: string) => seriesDetail(data, row('0', name)).head;
    expect(head(seriesName(a))).toBe('up');
    expect(head(`A · ${seriesName(a)}`)).toBe('A · up');
    expect(head(`A · ${seriesName(a)} · 1d earlier`)).toBe('A · up · 1d earlier');
    // The name of a legend's template stays as it is.
    expect(head('My line')).toBe('My line');
  });

  it('a series without labels, and a bucket, have their name', () => {
    expect(seriesDetail(dataOf({}), row('0', 'A · up'))).toEqual({ head: 'A · up', labels: [] });
    expect(seriesDetail(null, row('3', '≤ 250 ms'))).toEqual({ head: '≤ 250 ms', labels: [] });
  });

  it('when the line of another time is', () => {
    const a = { job: 'x' };
    const data = dataOf(a);
    expect(otherTime(data, row('0', `${seriesName(a)} · 1d earlier`))).toBe('1d earlier');
    expect(otherTime(data, row('0', seriesName(a)))).toBe('now');
  });

  it('room for 14 labels at most and 3 at least', () => {
    expect(labelsThatFit(900, 0)).toBe(14);
    expect(labelsThatFit(260, 0)).toBe(10);
    expect(labelsThatFit(260, 2)).toBe(8);
    expect(labelsThatFit(100, 0)).toBe(3);
  });

  it('cutMiddle keeps both ends, and whole characters', () => {
    expect(cutMiddle('short')).toBe('short');
    expect(cutMiddle('abcdefghijk', 7)).toBe('abcd…jk');
    expect(cutMiddle('😀'.repeat(8), 5)).toBe('😀😀😀…😀');
  });
});
