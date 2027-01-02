/** unit:label-order: in which order the labels of a series are named, and what a long value loses. */
import { describe, expect, it } from 'vitest';
import { seriesDetail } from '../charts/seriesDetail';
import { seriesName, type Labels } from '../data/frames';
import type { FrameData } from '../engine/api';
import { seriesRows, shortNames } from '../explore/seriesRows';
import type { ExploreResult } from './autovis';
import { inOrder } from './labelOrder';

const ID = `/kubepods.slice/kubepods-burstable.slice/${'0123456789abcdef'.repeat(3)}.scope`;
const POD = 'payments-checkout-service-production-eu-west-1-7d9f8b6c5-x2k9';
const A = {
  __name__: 'mem',
  id: `${ID}a`,
  image: `registry/web@sha256:${'ab12'.repeat(16)}a`,
  container: 'web',
  node: 'n1',
  pod: `${POD}0`,
  namespace: 'shop',
};
const B = { ...A, id: `${ID}b`, image: `${A.image}b`, container: 'db', node: 'n2', pod: `${POD}1` };

const resultOf = (...all: Labels[]): ExploreResult =>
  ({
    kind: 'series',
    source: 'range',
    series: all.map((labels, i) => ({
      key: String(i),
      labels,
      timestamps: new Float64Array([0]),
      values: new Float64Array([1]),
    })),
  }) as unknown as ExploreResult;
const shorts = (...all: Labels[]): (string | undefined)[] => {
  const r = resultOf(...all);
  return shortNames(seriesRows(r), r).map((x) => x.short);
};

describe('unit:label-order', () => {
  it('the metric, then pod, container, namespace and instance, then by name, the long ones last', () => {
    const names = ['zone', 'id', 'instance', 'app', 'namespace', '__name__', 'container', 'pod'];
    const labels = Object.fromEntries(names.map((n) => [n, n === 'id' ? ID : 'x']));
    expect(inOrder(labels, names).map((l) => l.name)).toEqual([
      '__name__',
      'pod',
      'container',
      'namespace',
      'instance',
      'app',
      'zone',
      'id',
    ]);
  });

  it('a row of the table says what differs in the order of the card, a pod whole and an id without its middle', () => {
    const [a = '', b = ''] = shorts(A, B);
    expect(a).toMatch(
      /^pod: payments-[^…]*-x2k90, container: web, node: n1, id: \/kubepods[^,]*…[^,]*a, image: registry[^,]*…[^,]*a$/,
    );
    expect(b).toMatch(/^pod: [^…]*-x2k91, container: db, node: n2, id: [^,]*b, image: [^,]*b$/);
    // The card has the same labels in the same order with the same words.
    const r = resultOf(A, B);
    if (r.kind !== 'series') throw new Error('no series');
    const [s] = r.series;
    const card = seriesDetail(r as unknown as FrameData, {
      key: s?.key ?? '',
      name: seriesName(A),
      colourIndex: 0,
      value: 1,
    });
    const own = card.labels.filter((l) => l.isOwn).map((l) => `${l.name}: ${l.value}`);
    expect(own.join(', ')).toBe(a);
  });

  it('the one label that differs is its value alone; the name for sorting and copying stays whole', () => {
    expect(shorts({ id: `${ID}a` }, { id: `${ID}b` })[0]).toMatch(/^\/kubepods.*….*a$/);
    expect(shorts({ pod: 'a', job: 'x' }, { pod: 'b', job: 'x' })).toEqual(['a', 'b']);
    const r = resultOf(A, B);
    expect(shortNames(seriesRows(r), r)[0]?.name).toBe(seriesName(A));
  });
});
