import { describe, expect, it } from 'vitest';
import { landscapeScene, mapScene, mostScene } from '../dev/boxScenes';
import { boxesRefused, boxWire, type BoxFrame } from './boxes';

const { spec, frame } = mapScene('dark');

describe('the seam of boxes', () => {
  it('takes as many as it says and refuses more', () => {
    const most = mostScene('light');
    expect(most.frame.id).toHaveLength(10_000);
    expect(most.frame.ribbonPx).toHaveLength(2_000);
    for (const s of [mapScene('light'), landscapeScene('dark'), most])
      expect(boxesRefused(s.spec, s.frame)).toBeNull();
    const more: BoxFrame = { ...frame, id: new Uint32Array(10_001) };
    expect(boxesRefused(spec, more)).toBe('more than 10000 boxes');
    expect(boxesRefused(spec, { ...frame, ribbonPx: new Float32Array(2_001) })).toBe(
      'more than 2000 ribbons',
    );
    const label = spec.labels[0];
    if (label === undefined) throw new Error('no label');
    expect(boxesRefused({ ...spec, labels: Array.from({ length: 501 }, () => label) }, frame)).toBe(
      'more than 500 labels',
    );
  });

  it.each(Object.keys(frame) as (keyof BoxFrame)[])('refuses %s of another length', (k) => {
    const short = { ...frame, [k]: frame[k]?.slice(1) };
    expect(boxesRefused(spec, short)).toBe('arrays of different lengths');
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
