// unit:prom-several, the lines of several queries in one chart, and unit:compare-run, those of an earlier time beside them
// (SRF-030, T02-005, T09 §4.9).
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../../data/frames';
import type { VisSpec } from '../../engine/api';
import type { Unit } from '../../i18n/format';
import { ser, W0 } from '../../test/exploreTestKit';
import { EMPTY_COMPLETENESS } from '../../test/histogramFixtures';
import type { ExploreResult } from '../../vis/autovis';
import { distinctPlan } from '../../vis/distinctColours';
import {
  coverageOf,
  earlierKey,
  keyOf,
  mergeAnswers,
  mergedPlan,
  scalesOf,
  withEarlier,
  withLimit,
  withOneInTooltip,
  type Answer,
} from './several';

const NONE: Unit = { kind: 'none' };
const BYTES: Unit = { kind: 'bytes' };
const range = (series: SeriesFrame[]): ExploreResult => ({
  kind: 'series',
  source: 'range',
  series,
  stepMs: 5000,
  completeness: EMPTY_COMPLETENESS,
});
const answer = (at: number, text: string, series: SeriesFrame[], unit: Unit = NONE): Answer => ({
  at,
  letter: 'ABCDEF'.charAt(at),
  text,
  result: range(series),
  units: { value: unit, count: NONE },
});
const jobs = (...names: string[]) => names.map((job, i) => ser(i + 1, { job }, [i, i + 1]));
const O = { isolatedKey: null, title: 'Result' };
const styles = (spec: VisSpec | null) => (spec?.kind === 'line' ? (spec.seriesStyle ?? {}) : {});

describe('unit:prom-several the lines', () => {
  it('the same labels of two queries are two lines, each called by its letter', () => {
    const m = mergeAnswers([
      answer(0, 'a', jobs('x', 'y')),
      answer(1, 'sum(b)', [ser(9, {}, [1, 2])]),
      answer(2, 'c', jobs('x', 'y')),
    ]);
    const keys = m?.result.series.map((s) => s.key) ?? [];
    expect(new Set(keys).size).toBe(5);
    expect(keys.every((k) => /^[0-9a-f]{16}$/.test(k))).toBe(true);
    expect(keys.map((k) => m?.short.get(k))).toEqual(['A · x', 'A · y', 'B · b', 'C · x', 'C · y']);
    expect(m?.result.series.map((s) => s.name)).toEqual([
      'A · {job="x"}',
      'A · {job="y"}',
      'B · b',
      'C · {job="x"}',
      'C · {job="y"}',
    ]);
    expect(keys.map((k) => m?.lines.get(k)?.at)).toEqual([0, 0, 1, 2, 2]);
  });

  it('a key goes there and back', () => {
    const K = '0123456789abcdef';
    for (const l of ['A', 'B', 'C', 'D', 'E', 'F']) expect(keyOf(l, keyOf(l, K))).toBe(K);
    expect(earlierKey(earlierKey(K))).toBe(K);
    const all = ['A', 'B', 'C', 'D', 'E', 'F'].map((l) => keyOf(l, K));
    expect(new Set([...all, earlierKey(K)]).size).toBe(7);
    expect(keyOf('A', K)).toBe(K);
  });

  it('eight lines have eight colours, and another query changes none of those before', () => {
    const a = answer(0, 'a', jobs('1', '2', '3', '4'));
    const b = answer(1, 'b', jobs('1', '2', '3', '4'));
    const alone = mergeAnswers([a]);
    const both = mergeAnswers([a, b]);
    expect(new Set(both?.colours.values()).size).toBe(8);
    for (const [key, colour] of alone?.colours ?? []) expect(both?.colours.get(key)).toBe(colour);
    // Also while it is hidden.
    const only = mergeAnswers([b], [a]);
    for (const [key, colour] of only?.colours ?? []) expect(both?.colours.get(key)).toBe(colour);
    expect(only?.result.series).toHaveLength(4);
    // As the query alone was drawn before there was another.
    const plan = distinctPlan('line', a.result, { ...O, units: a.units });
    for (const s of a.result.kind === 'series' ? a.result.series : [])
      expect(both?.colours.get(s.key)).toBe(
        styles(plan.spec)[s.key]?.colour ?? parseInt(s.key.at(-1) ?? '0', 16) % 8,
      );
  });

  it('a text has no lines, a number is one', () => {
    const text: ExploreResult = { kind: 'string', value: 'x', completeness: EMPTY_COMPLETENESS };
    const one: ExploreResult = {
      kind: 'scalar',
      scalar: { timestampMs: W0, value: 3 },
      completeness: EMPTY_COMPLETENESS,
    };
    const units = { value: NONE, count: NONE };
    expect(mergeAnswers([{ at: 0, letter: 'A', text: '"x"', result: text, units }])).toBeNull();
    const m = mergeAnswers([
      { at: 0, letter: 'A', text: '"x"', result: text, units },
      { at: 1, letter: 'B', text: '1 + 2', result: one, units },
    ]);
    expect(m?.result.series.map((s) => s.name)).toEqual(['B · 1 + 2']);
  });
});

describe('unit:prom-several the axes', () => {
  it('another unit stands on the right, several others without one', () => {
    const [b, s]: readonly [Unit, Unit] = [BYTES, { kind: 'time', base: 's' }];
    const of = (...units: Unit[]) =>
      scalesOf(units.map((unit, i) => ({ unit, metric: `m${String(i)}` })));
    expect(of(b, b)).toMatchObject({ left: b, right: null, isOne: true });
    expect(of(b, s, s)).toMatchObject({ right: s, onRight: [false, true, true], isOne: false });
    expect(of(b, s, NONE)).toMatchObject({ right: NONE, onRight: [false, true, true] });
  });

  it('a metric of the same family whose unit nobody knows stays on the same axis', () => {
    const all = [
      { unit: BYTES, metric: 'pool_memory_used_bytes' },
      { unit: NONE, metric: 'pool_memory_rss' },
    ];
    expect(scalesOf(all)).toMatchObject({ right: null, onRight: [false, false], isOne: false });
    const other = [...all.slice(0, 1), { unit: NONE, metric: 'pool_size' }];
    expect(scalesOf(other).onRight).toEqual([false, true]);
  });

  it('the plan has them, and each line its unit', () => {
    const m = mergeAnswers([answer(0, 'a', jobs('x'), BYTES), answer(1, 'b', jobs('x'))]);
    if (m === null) throw new Error('no lines');
    const { plan, formats } = mergedPlan('line', m, O);
    const [a = '', b = ''] = m.result.series.map((s) => s.key);
    expect(plan.spec).toMatchObject({
      unit: BYTES,
      axes: [
        { side: 'left', unit: BYTES },
        { side: 'right', unit: NONE },
      ],
    });
    expect([styles(plan.spec)[a]?.axis, styles(plan.spec)[b]?.axis]).toEqual([undefined, 'right']);
    expect([formats?.[a]?.unit, formats?.[b]?.unit]).toEqual([BYTES, NONE]);
  });
});

const DAY = 86_400_000;
const before = (s: SeriesFrame, off = 0): SeriesFrame => ({
  ...s,
  timestamps: s.timestamps.map((t) => t - DAY + off),
  values: s.values.map((v) => v * 10),
});

describe('unit:compare-run the lines of an earlier time', () => {
  const now = jobs('x', 'y');
  const [x, y] = now as [SeriesFrame, SeriesFrame];
  const plan = distinctPlan('line', range(now), { ...O, units: { value: NONE, count: NONE } });
  const e = (series: SeriesFrame[]) => ({ cmp: '1d', agoMs: DAY, series });

  it('are dashed, in the colour of the line with the same labels, over the time now', () => {
    const out = withEarlier(plan, e([before(y), before(x)]), '1d earlier');
    const series = out.data?.kind === 'series' ? out.data.series : [];
    expect(series.map((s) => [s.key, s.name])).toEqual([
      [x.key, undefined],
      [y.key, undefined],
      [earlierKey(y.key), '{job="y"} · 1d earlier'],
      [earlierKey(x.key), '{job="x"} · 1d earlier'],
    ]);
    expect([...(series[3]?.timestamps ?? [])]).toEqual([...x.timestamps]);
    expect([...(series[3]?.values ?? [])]).toEqual([0, 10]);
    const style = styles(out.spec)[earlierKey(x.key)];
    expect(style?.own?.dash).toEqual([5, 4]);
    expect(style?.own?.fill).toBeNull();
    const colour = styles(plan.spec)[x.key]?.colour ?? parseInt(x.key.at(-1) ?? '0', 16) % 8;
    expect(style?.colour).toBe(colour);
  });

  it('a line and its own of an earlier time are a pair in the tooltip, which is about one line', () => {
    const tip = (p: typeof plan) => {
      const { spec } = withOneInTooltip(p);
      return spec?.kind === 'line' ? spec.tooltip : undefined;
    };
    expect(tip(plan)).toEqual({ mode: 'single', sort: 'desc' });
    expect(tip(withEarlier(plan, e([before(x)]), '1d earlier'))?.pairs).toEqual({
      [x.key]: earlierKey(x.key),
      [earlierKey(x.key)]: x.key,
    });
  });

  it('stand on the times of the lines now, also when the step doesn’t go into the time between', () => {
    const out = withEarlier(plan, e([before(x, 1700)]), '1d earlier');
    const last = out.data?.kind === 'series' ? out.data.series.at(-1) : undefined;
    expect([...(last?.timestamps ?? [])]).toEqual([...x.timestamps]);
  });

  it('of a finer step, while the next are read, stand once on each time', () => {
    const t0 = x.timestamps[0] ?? 0;
    const fine = {
      ...x,
      timestamps: Float64Array.from([0, 1000, 2000, 3000, 4000, 5000], (t) => t0 - DAY + t),
      values: Float64Array.from([1, 2, 3, 4, 5, 6]),
    };
    const out = withEarlier(plan, e([fine]), '1d earlier');
    const last = out.data?.kind === 'series' ? out.data.series.at(-1) : undefined;
    expect([...(last?.timestamps ?? [])]).toEqual([...x.timestamps]);
    expect([...(last?.values ?? [])]).toEqual([3, 6]);
  });

  it('are left out without a line now, and counted either way', () => {
    const [, , z] = jobs('x', 'y', 'z') as [SeriesFrame, SeriesFrame, SeriesFrame];
    const empty = { ...before(y), values: y.values.map(() => NaN) };
    const then = [before(x), empty, before(z)];
    const out = withEarlier(plan, e(then), '1d earlier');
    expect(out.data?.kind === 'series' && out.data.series.length).toBe(3);
    expect(coverageOf(now, then)).toEqual({ without: 1, gone: 1 });
    expect(withEarlier(plan, e([]), '1d earlier')).toBe(plan);
  });

  it('are on lines alone; a limit on lines and bars', () => {
    const at = (vis: 'line' | 'bars' | 'stat') =>
      distinctPlan(vis, range(now), { ...O, units: { value: NONE, count: NONE } });
    expect(withEarlier(at('bars'), e([before(x)]), '')).toEqual(at('bars'));
    expect(withLimit(at('bars'), 5, 'Limit 5').spec).toMatchObject({ thresholds: [{ value: 5 }] });
    expect(withLimit(at('stat'), 5, 'Limit 5')).toEqual(at('stat'));
  });
});
