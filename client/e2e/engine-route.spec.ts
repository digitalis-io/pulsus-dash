/**
 * `e2e:engine-kind-swap` (#69 Part 1, plan §3.5, §5; VIZ-001): a frame whose spec goes line →
 * geomap → line comes back to the engine (the rebind), on a fresh canvas, keeping its selection and
 * time window. The gallery's 3D set has the `kind-swap` entry with buttons for each kind.
 */
import { expect, test } from '@playwright/test';
import { leg, tierOf } from './engine.ts';
import { open } from './helpers.ts';
import { SET_3D, chart, entry } from './view3d.ts';

test('e2e:engine-kind-swap: line → geomap → line rebinds to the engine', async ({ page }, info) => {
  await leg(info, async () => {
    const tier = tierOf(info);
    await open(page, `${SET_3D}${tier.query}`);
    const e = entry(page, 'kind-swap');
    const live = e.locator('canvas:not([data-retired])');
    await expect(live).toHaveAttribute('data-engine', tier.engine);
    await e.getByRole('button', { name: 'Select pod a' }).click();
    await expect(chart(page, 'kind-swap')).toHaveAttribute('data-view', /./);
    const view = await chart(page, 'kind-swap').getAttribute('data-view');
    await e.getByRole('button', { name: 'Show as geomap' }).click();
    await expect(live).toHaveAttribute('data-engine', 'canvas2d');
    await e.getByRole('button', { name: 'Show as line' }).click();
    await expect(live).toHaveAttribute('data-engine', tier.engine);
    await expect(e.locator('canvas')).toHaveCount(2);
    await expect(e.locator('canvas[data-retired]')).toHaveCount(1);
    await expect(e.locator('[data-engine-notice]')).toHaveCount(0);
    await expect(chart(page, 'kind-swap')).toHaveAttribute('data-view', view ?? '');
    await expect(chart(page, 'kind-swap')).toHaveAttribute('data-selection-keys', /^[0-9a-f]{16}$/);
  });
});
