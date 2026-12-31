import { describe, expect, it } from 'vitest';
import { landscapeScene, mapScene, mostScene } from '../dev/boxScenes';
import { boxesRefused, boxWire, type BoxesSpec, type BoxFrame } from './boxes';

const { spec, frame } = mapScene('dark');

describe('the seam of boxes', () => {
  it('takes as many as it says and refuses more', () => {
    const most = mostScene('light');
    expect(most.frame.id).toHaveLength(10_000);
    expect(most.frame.ribbonPx).toHaveLength(2_000);
    for (const s of [mapScene('light'), landscapeScene('dark'), most])
      expect(boxesRefused(s.spec, s.frame)).toBeNull();
    const more: BoxFrame = { ...frame, id: new Uint32Array(10_001) };
    expect(boxesRefused(spec, more)).toEqual({ why: 'many', what: 'more than 10000 boxes' });
    expect(boxesRefused(spec, { ...frame, ribbonPx: new Float32Array(2_001) })).toEqual({
      why: 'many',
      what: 'more than 2000 ribbons',
    });
    const label = spec.labels[0];
    if (label === undefined) throw new Error('no label');
    expect(
      boxesRefused({ ...spec, labels: Array.from({ length: 501 }, () => label) }, frame),
    ).toEqual({ why: 'many', what: 'more than 500 labels' });
  });

  it.each(Object.keys(frame) as (keyof BoxFrame)[])('refuses %s of another length', (k) => {
    const short = { ...frame, [k]: frame[k]?.slice(1) };
    expect(boxesRefused(spec, short)).toMatchObject({ why: 'wrong' });
  });

  const spoilt = (
    k: 'box' | 'stand' | 'ribbon' | 'ribbonPx' | 'ribbonSpeed',
    i: number,
    v: number,
  ) => {
    const a = (frame[k] ?? frame.box).slice();
    a[i] = v;
    return { ...frame, [k]: a };
  };
  it.each([
    ['a place that is no number', spoilt('box', 0, NaN)],
    ['a place without end', spoilt('stand', 4, Infinity)],
    ['a width below 0', spoilt('box', 2, -1)],
    ['a depth below 0', spoilt('stand', 3, -1)],
    ['a height below 0', spoilt('stand', 5, -1)],
    ['a ribbon’s point', spoilt('ribbon', 7, NaN)],
    ['a ribbon’s standing point', { ...frame, ribbonStand: frame.ribbon.map(() => NaN) }],
    ['a ribbon’s width', spoilt('ribbonPx', 0, NaN)],
    ['a ribbon’s speed', spoilt('ribbonSpeed', 0, Infinity)],
  ])('refuses what the engine would: %s', (_, f) => {
    expect(boxesRefused(spec, f)).toMatchObject({ why: 'wrong' });
  });

  it('a place below 0 is a place', () => {
    expect(boxesRefused(spec, spoilt('box', 0, -3))).toBeNull();
    expect(boxesRefused(spec, spoilt('box', 4, -3))).toBeNull();
  });

  const { span } = spec;
  const label = { id: 1, text: 'a', at: [0, 0, 0], keep: false } as const;
  it.each<[string, Partial<BoxesSpec>, 'wrong' | 'empty']>([
    ['a span of no width', { span: { ...span, x1: span.x0 } }, 'empty'],
    ['a span of no height', { span: { ...span, z1: span.z0 } }, 'empty'],
    ['a span turned round', { span: { ...span, x1: span.x0 - 1 } }, 'empty'],
    ['a span that is no number', { span: { ...span, z0: NaN } }, 'wrong'],
    ['a corner below 0', { corner: -1 }, 'wrong'],
    ['a corner that is no number', { corner: NaN }, 'wrong'],
    ['a name’s place', { labels: [{ ...label, at: [0, NaN, 0] }] }, 'wrong'],
    ['a name’s standing place', { labels: [{ ...label, stand: [0, 0, Infinity] }] }, 'wrong'],
    ['a name’s box', { labels: [{ ...label, id: -1 }] }, 'wrong'],
    ['a floor', { floors: [{ y: NaN, name: 'a' }] }, 'wrong'],
    ['the home', { home: { yaw: NaN, pitch: 0 } }, 'wrong'],
    ['the focus', { focus: [1.5] }, 'wrong'],
    ['the selected box', { selected: NaN }, 'wrong'],
  ])('refuses what the engine would: %s', (_, s, why) => {
    expect(boxesRefused({ ...spec, ...s }, frame)).toMatchObject({ why });
  });

  it('sends places, no words', () => {
    const json = JSON.stringify(boxWire(spec));
    expect(json).not.toMatch(/checkout|Entry|Who calls/);
    expect(boxWire({ ...spec, home: undefined, focus: [3] } as never)).toMatchObject({
      span: [-0.2, -0.75, 20.2, 9.65],
      under: true,
      focus: [3],
      selected: null,
      home: [-0.5, 0.42],
    });
  });
});
