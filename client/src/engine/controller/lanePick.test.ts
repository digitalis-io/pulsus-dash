/**
 * The waterfall's lane pick (owner direction, #69 Part 1; VIZ-085): a click on a lane of the 3D
 * line selects that series. The pointer goes through the oblique pose to each lane's polyline;
 * the nearest within 8 px wins, its nearest sample reported.
 */
import { describe, expect, it } from 'vitest';
import { pickLane } from './lanePick';
import { obliquePose, project } from './view3dMath';

const STAGE = {
  css: { w: 1000, h: 600 },
  plot: { x: 60, y: 10, width: 920, height: 560 },
};
const A = STAGE.plot.width / STAGE.plot.height;
const W = { fromMs: 0, toMs: 3_600_000 };
const DOMAIN = { min: 0, max: 100 };

const series = (key: string, v: number) => ({
  key,
  timestamps: Float64Array.from({ length: 61 }, (_, i) => i * 60_000),
  values: Float64Array.from({ length: 61 }, () => v),
});
const S = [series('a', 20), series('b', 40), series('c', 60), series('d', 80)];
const DEPTH = 0.72;

describe('pickLane', () => {
  it('picks the lane under the pointer, through the oblique shear', () => {
    const pose = obliquePose(STAGE, DEPTH);
    for (const [k, s] of S.entries()) {
      const z = (k * DEPTH) / (S.length - 1);
      const at = project(pose, STAGE, [0.5 * A, (s.values[0] ?? 0) / 100, z]);
      if (at === null) throw new Error('behind');
      const hit = pickLane(pose, STAGE, DOMAIN, W, S, DEPTH, { x: at.x, y: at.y + 3 });
      expect(hit?.key).toBe(s.key);
      expect(hit?.tMs).toBe(30 * 60_000);
      expect(hit?.value).toBe(s.values[0]);
    }
  });

  it('nothing away from every lane', () => {
    const pose = obliquePose(STAGE, DEPTH);
    expect(pickLane(pose, STAGE, DOMAIN, W, S, DEPTH, { x: 70, y: 590 })).toBeNull();
  });
});
