/**
 * `e2e:engine-labels` (#69 Part 1, plan §4.1, §5; ADR-0022, ADR-0023): an engine line frame with two
 * thresholds and three events reports their label boxes in its summary — the same as Canvas 2D's
 * for the same frame — and each label gets its keyboard-reachable target.
 */
import { expect, test, type Page } from '@playwright/test';
import type { FrameSummary } from '../src/engine/api.ts';
import { leg, tierOf } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, entry } from './view3d.ts';

const ID = 'line-labels';

async function summary(page: Page): Promise<FrameSummary> {
  await expect(entry(page, ID)).toHaveAttribute('data-summary', /.+/);
  const s = await entry(page, ID).getAttribute('data-summary');
  return JSON.parse(s ?? 'null') as FrameSummary;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= 1;

test('e2e:engine-labels: threshold and event labels, as Canvas 2D lays them out', async ({
  page,
}, info) => {
  await leg(info, async () => {
    await open(page, `${SET_3D}&engine=canvas2d`);
    const c2d = await summary(page);
    await open(page, `${SET_3D}${tierOf(info).query}`);
    await expect(entry(page, ID).locator('canvas:not([data-retired])')).toHaveAttribute(
      'data-engine',
      tierOf(info).engine,
    );
    const s = await summary(page);
    expect(s.thresholdLabels).toHaveLength(2);
    expect(s.eventLabels.length).toBe(c2d.eventLabels.length);
    expect(s.eventLabels.flatMap((l) => l.ids)).toHaveLength(3);
    for (const [k, l] of s.thresholdLabels.entries()) {
      const c = c2d.thresholdLabels[k];
      expect(l.text).toBe(c?.text);
      expect(l.clipped).toBe(c?.clipped);
      expect(near(l.box.x, c?.box.x ?? NaN) && near(l.box.y, c?.box.y ?? NaN)).toBe(true);
    }
    for (const [k, l] of s.eventLabels.entries()) {
      const c = c2d.eventLabels[k];
      expect(l.ids).toEqual(c?.ids);
      expect(l.text).toBe(c?.text);
      expect(near(l.box.x, c?.box.x ?? NaN)).toBe(true);
    }
    // Every event label is a keyboard target.
    const targets = entry(page, ID).locator('[data-event-hit]');
    await expect(targets).toHaveCount(s.eventLabels.length);
    await targets.first().focus();
    await expect(targets.first()).toBeFocused();
  });
});
