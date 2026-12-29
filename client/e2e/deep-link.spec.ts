import { expect, test } from '@playwright/test';
import { open, openPicker, searchOf, timeTrigger, waitReady } from './helpers.ts';

test.describe('e2e:deep-link', () => {
  test('time range from the URL, a quick range, and Back', async ({ page }) => {
    await open(page, '/t/demo/query/promql?from=now-6h&to=now');
    await expect(timeTrigger(page)).toHaveText(/^Last 6 hours/);
    const dialog = await openPicker(page);
    await dialog.getByRole('option', { name: 'Last 24 hours' }).click();
    await expect.poll(() => searchOf(page)['from']).toBe('now-24h');
    await expect(timeTrigger(page)).toHaveText(/^Last 24 hours/);
    await page.goBack();
    await expect(timeTrigger(page)).toHaveText(/^Last 6 hours/);
    expect(searchOf(page)['from']).toBe('now-6h');
  });

  test('an absolute range, the ] key, and Back', async ({ page }) => {
    // An hour before the suite's now (T, 13:03): `]` steps a whole width forward without passing
    // now, which the step would clamp to (#319).
    const url =
      '/t/demo/board/b-1?from=2026-11-19T11:03:00.000Z&to=2026-11-19T12:03:00.000Z&refresh=off';
    await open(page, url);
    await expect(timeTrigger(page)).toHaveText(/19 Nov 2026, 11:03:00 – 12:03:00/);
    const original = page.url();
    await page.locator('main').focus();
    await page.keyboard.press(']');
    await expect(timeTrigger(page)).toHaveText(/19 Nov 2026, 12:03:00 – 13:03:00/);
    await page.goBack();
    await expect(timeTrigger(page)).toHaveText(/19 Nov 2026, 11:03:00 – 12:03:00/);
    expect(page.url()).toBe(original);
  });

  test('explore query, vis and range', async ({ page }) => {
    await open(
      page,
      '/t/demo/query/promql?q=stub_metric&vis=bars&from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z',
    );
    await page.reload();
    await waitReady(page, '/t/demo/query/promql');
    const search = searchOf(page);
    expect(search['q']).toBe('stub_metric');
    expect(search['vis']).toBe('bars');
    expect(search['from']).toBe('2026-11-19T12:00:00.000Z');
    expect(search['to']).toBe('2026-11-19T13:00:00.000Z');
    await expect(page.getByRole('textbox', { name: 'PromQL query' })).toHaveText('stub_metric');
    await expect(page.getByRole('radio', { name: 'Bars' })).toBeChecked();
    await expect(timeTrigger(page)).toContainText('12:00');
    await expect
      .poll(() => page.locator('[data-chart-frame] canvas').getAttribute('aria-label'))
      .toMatch(/^Query result: stacked bar chart, 3 series/);
  });

  test('explore logs: query, order, wrap and range (plan #66 Part C)', async ({ page }) => {
    const url =
      '/t/demo/query/logql?q=%7Bservice_name%3D%22stub%22%7D&dir=forward&wrap=on&from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z';
    await open(page, url);
    await page.reload();
    await waitReady(page, '/t/demo/query/logql');
    const search = searchOf(page);
    expect(search['q']).toBe('{service_name="stub"}');
    expect(search['dir']).toBe('forward');
    expect(search['wrap']).toBe('on');
    expect(search['from']).toBe('2026-11-19T12:00:00.000Z');
    expect(search['to']).toBe('2026-11-19T13:00:00.000Z');
    await expect(page.getByRole('textbox', { name: 'LogQL query' })).toHaveText(
      '{service_name="stub"}',
    );
    await expect(page.getByRole('radio', { name: 'Oldest first' })).toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Wrap lines' })).toBeChecked();
    await expect(timeTrigger(page)).toContainText('12:00');
  });

  const RANGE = 'from=2026-11-19T12%3A00%3A00.000Z&to=2026-11-19T13%3A00%3A00.000Z&refresh=off';
  for (const [old, now, box, text] of [
    [
      `explore/metrics?${RANGE}&f=env%3Dprod&q=stub_metric&vis=bars#here`,
      `query/promql?${RANGE}&f=env%3Dprod&q=stub_metric&vis=bars#here`,
      'PromQL query',
      'stub_metric',
    ],
    [
      `explore/logs?${RANGE}&dir=forward&f=env%3Dprod&q=%7Bservice_name%3D%22stub%22%7D&wrap=on#here`,
      `query/logql?${RANGE}&dir=forward&f=env%3Dprod&q=%7Bservice_name%3D%22stub%22%7D&wrap=on#here`,
      'LogQL query',
      '{service_name="stub"}',
    ],
  ] as const) {
    test(`the old address ${old.split('?')[0] ?? ''} opens the page with its state, and Back leaves it`, async ({
      page,
    }) => {
      await open(page, '/t/demo/boards');
      const boards = page.url();
      const steps = await page.evaluate(() => history.length);
      await page.goto(`/t/demo/${old}`);
      await expect.poll(() => page.url().split('/t/demo/')[1]).toBe(now);
      await expect(page.getByRole('textbox', { name: box })).toHaveText(text);
      await expect(page.getByRole('button', { name: 'Remove filter env=prod' })).toBeVisible();
      expect(await page.evaluate(() => history.length)).toBe(steps + 1);
      await page.goBack();
      await waitReady(page, '/t/demo/boards');
      expect(page.url()).toBe(boards);
    });
  }
});
