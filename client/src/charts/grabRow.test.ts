import { describe, expect, it } from 'vitest';
import type { FrameData, HoverRow } from '../engine/api';
import { seriesName } from '../data/frames';
import { grabRow, storedUnit } from './grabRow';
import { seriesDetail } from './seriesDetail';

const id = '/a/'.repeat(60);
const A = { __name__: 'cpu', job: 'k', id, pod: 'web-1', cpu: '0', empty: '' };
const B = { ...A, cpu: '1' };
const data = {
  kind: 'series',
  series: [
    { key: 'a', labels: A },
    { key: 'b', labels: B },
  ],
} as unknown as FrameData;
const hover = (key: string, name: string): HoverRow => ({ key, name, colourIndex: 0, value: 0.5 });

describe('unit:grab-row', () => {
  it('the metric, then the labels as the tooltip orders them, with their whole values', () => {
    const row = hover('b', seriesName(B));
    const got = grabRow(data, row, '50 %', { kind: 'percentunit' });
    expect(got).toMatchObject({ value: 0.5, shown: '50 %', unit: 'ratio', own: '' });
    const names = got.labels?.map(([n]) => n);
    expect(names).toEqual(['__name__', 'cpu', 'pod', 'job', 'id']);
    const shown = seriesDetail(data, row).labels.map((l) => l.name);
    expect(shown.filter((n) => n in B)).toEqual(names?.slice(1));
    expect(got.labels?.at(-1)).toEqual(['id', id]);
  });

  it('what the name says beside the labels', () => {
    const own = (name: string) => grabRow(data, hover('a', name), '', { kind: 'none' }).own;
    expect(own(`A · ${seriesName(A)} · 1d earlier`)).toBe('A · 1d earlier');
    expect(own('CPU 0')).toBe('CPU 0');
  });

  it('a row that is no series has its name only', () => {
    const got = grabRow(null, hover('x', '1 – 2'), '3', { kind: 'none' });
    expect(got).toEqual({ name: '1 – 2', value: 0.5, shown: '3', unit: '' });
  });

  it('the unit is that of the stored value', () => {
    expect(storedUnit({ kind: 'time', base: 'ms' })).toBe('ms');
    expect(storedUnit({ kind: 'bytes' })).toBe('B');
    expect(storedUnit({ kind: 'percent' })).toBe('%');
  });
});
