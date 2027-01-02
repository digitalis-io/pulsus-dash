/** unit:label-order: in which order the labels of a series are named, and what a long value loses. */
import { describe, expect, it } from 'vitest';
import { seriesDetail } from '../charts/seriesDetail';
import { seriesName, type Labels } from '../data/frames';
import type { FrameData } from '../engine/api';
import { seriesRows, shortNames } from '../explore/seriesRows';
import type { ExploreResult } from './autovis';
import { cutMiddle, inOrder, shownValues } from './labelOrder';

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
    expect(inOrder(labels, names, shownValues([labels])).map((l) => l.name)).toEqual([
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

  const pods = ['0', '1', '2'].map(
    (k) => `/kubepods.slice/kubepods-burstable.slice/pod${k}-aaaa.slice/containers/main.scope`,
  );

  it('a value is cut in its middle only as long as it stays another one: what differs is kept', () => {
    const all = pods.map((id) => ({ id }));
    const shown = shownValues(all);
    const cut = pods.map((v) => shown('id', v));
    expect(new Set(cut).size).toBe(3);
    cut.forEach((v, i) => {
      expect(v.length).toBeLessThanOrEqual(40);
      expect(v).toContain(`pod${String(i)}-`);
      expect(v).toMatch(/^\/kube.*….*….*scope$/);
    });
    // Alone, or told apart by their ends, they have the one cut.
    expect(shownValues([{ id: pods[0] ?? '' }])('id', pods[0] ?? '')).toBe(
      cutMiddle(pods[0] ?? '', 40),
    );
    // The rows of the table and the card say the same.
    expect(shorts(...all)).toEqual(cut);
    const r = resultOf(...all);
    const card = (i: number) =>
      seriesDetail(r as unknown as FrameData, {
        key: String(i),
        name: seriesName(all[i] ?? {}),
        colourIndex: 0,
        value: 1,
      }).labels[0]?.value;
    expect([0, 1, 2].map(card)).toEqual(cut);
  });

  it('what differs at length shows in part, and no two different values ever read the same', () => {
    const a = `${'x'.repeat(50)}${'a'.repeat(70)}${'y'.repeat(50)}`;
    const b = a.replaceAll('a', 'b');
    const shown = shownValues([{ path: a }, { path: b }]);
    const cut = [shown('path', a), shown('path', b)];
    expect(cut[0]).not.toBe(cut[1]);
    for (const v of cut) expect(v.length).toBeLessThanOrEqual(72);
    let seed = 7;
    const next = (n: number): number => (seed = (seed * 48_271) % 2_147_483_647) % n;
    for (let round = 0; round < 300; round++) {
      const values = Array.from({ length: 2 + next(6) }, () => {
        const text = Array.from({ length: 60 + next(60) }, () => 'ab'[next(20) === 0 ? 1 : 0]);
        return text.join('');
      });
      for (const most of [undefined, 12, 20]) {
        const f = shownValues(
          values.map((id) => ({ id })),
          most,
        );
        expect(new Set(values.map((v) => f('id', v))).size).toBe(new Set(values).size);
      }
    }
  });

  it('for a narrow row: as few labels as tell the rows apart, short', () => {
    const briefs = (...all: Labels[]) => {
      const r = resultOf(...all);
      return shortNames(seriesRows(r), r).map((x) => x.brief);
    };
    const long = { pod: `${POD}0`, id: `${ID}a` };
    // The pod is enough.
    expect(briefs(long, { pod: `${POD}1`, id: `${ID}b` })).toEqual([
      'payments-ch…-x2k90',
      'payments-ch…-x2k91',
    ]);
    // Two containers of one pod, among others.
    const two = briefs(
      { ...long, container: 'web' },
      { ...long, container: 'db' },
      { ...long, pod: `${POD}1`, container: 'web' },
    );
    expect(two).toEqual(['payment…2k90, web', 'payment…2k90, db', 'payment…2k91, web']);
    expect(new Set(briefs(...pods.map((id) => ({ id })))).size).toBe(3);
  });

  it('a narrow row has no name of a label, which would push the end of the value out', () => {
    const pods = ['0', '1'].map((k) => ({ kubernetes_pod_name: `${POD}${k}`, uid: k }));
    const r = resultOf(...pods);
    expect(shortNames(seriesRows(r), r).map((x) => x.brief)).toEqual([
      'payments-ch…-x2k90',
      'payments-ch…-x2k91',
    ]);
  });

  it('of very long values the first place that differs is kept, with both ends', () => {
    const at = (a: string, b: string): string =>
      `select ${'x'.repeat(600)}${a}${'y'.repeat(900)}${b}${'z'.repeat(80)} end`;
    const queries = [at('one', 'p'), at('two', 'q'), at('two', 'r')];
    const shown = shownValues(queries.map((query) => ({ query })));
    const cut = queries.map((v) => shown('query', v));
    expect(new Set(cut).size).toBe(3);
    for (const v of cut) {
      expect(v.length).toBeLessThanOrEqual(72);
      expect(v).toMatch(/^select x+….*….*z end$/);
    }
    expect(cut[0]).toContain('one');
  });

  it('the metric is called as on the card', () => {
    expect(shorts({ __name__: 'up', job: 'a' }, { __name__: 'down', job: 'b' })[0]).toBe(
      'metric: up, job: a',
    );
  });
});
