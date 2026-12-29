import { test, type Locator, type Page } from '@playwright/test';
import { HTTP_BFF } from './bff.ts';
import { createBoard, deleteBoard } from './boardApi.ts';
import { boardUrl } from './legendBeside.ts';
import { answerValues } from './mappedBoard.ts';
import { DISK_PANELS, DISKS, PLAIN, PERCENT } from './percentBoard.ts';
const OUT = '/home/hayato/git/pulsus-dash/plans/423/shots-d/';
const step = (value: number, state: string) => ({ value, state, label: '' });
const at = (id: string, title: string, y: number, vis: object) => ({ ...PLAIN, id, title, grid: [0, y, 12, 8], vis: { ...(PLAIN.vis as object), ...vis } });
const PANELS = [
  ...DISK_PANELS,
  at('p-3', 'Tiles', 8, { kind: 'stat', unit: { id: 'bytes' }, thresholds: PERCENT, options: { min: 0, max: 500, layout: 'grid', textMode: 'valueAndName' }, fields: { overrides: [{ match: { by: 'name', name: 'archive' }, set: { max: 1000 } }, { match: { by: 'name', name: 'spool' }, set: { thresholds: { direction: 'above', steps: [step(50, 'degraded')] }, mappings: [{ match: { kind: 'range', gte: 55 }, text: 'Fine', colour: { role: 'state', state: 'ok' } }] } }] } }),
  at('p-4', 'Unknown', 16, { kind: 'gauge', unit: { id: 'bytes' }, thresholds: PERCENT, options: { layout: 'grid' }, fields: { overrides: [{ match: { by: 'name', name: 'tmp' }, set: { min: 100, max: 100.5 } }, { match: { by: 'name', name: 'cache' }, set: { unit: { id: 'seconds' } } }] } }),
  at('p-5', 'Table', 24, { kind: 'table', options: { columns: [{ field: 'Last', cell: { type: 'colorBackground' } }] }, fields: { overrides: [{ match: { by: 'name', name: 'Last' }, set: { thresholds: { direction: 'above', steps: [step(80, 'watch'), step(400, 'failing')] } } }] } }),
] as never;
async function edit(page: Page, title: string): Promise<Locator> {
  const e = page.getByRole('button', { name: 'Edit board' });
  if (await e.isVisible()) await e.click();
  await page.getByRole('button', { name: `Panel menu: ${title}` }).click();
  await page.getByRole('menuitem', { name: 'Edit panel' }).click();
  const d = page.getByRole('dialog', { name: 'Edit panel' });
  await d.locator('[data-thresholds=""]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(900);
  return d;
}
for (const phone of [false, true])
  test.describe(phone ? 'phone' : 'desktop', () => {
    test.use({ baseURL: HTTP_BFF, deviceScaleFactor: 2, viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
    for (const theme of ['light', 'dark'] as const)
      test(`shots ${theme} ${phone ? 'phone' : 'desk'}`, async ({ page, request }) => {
        test.setTimeout(240_000);
        const P = `${OUT}${phone ? 'phone-' : ''}`;
        await answerValues(page, DISKS);
        const uid = await createBoard(request, `Threshold shots ${crypto.randomUUID().slice(0, 4)}`, PANELS);
        await page.addInitScript((t) => { localStorage.setItem('pulsus-dash.theme', t); }, theme);
        await page.goto(boardUrl(uid));
        await page.waitForTimeout(2500);
        await page.screenshot({ path: `${P}board-${theme}.png`, fullPage: true });
        for (const title of ['Dials', 'Tiles', 'Unknown', 'Table']) {
          await page.goto('about:blank');
          await page.goto(boardUrl(uid));
          const d = await edit(page, title);
          const name = title.toLowerCase();
          await page.screenshot({ path: `${P}${name}-${theme}.png` });
          await d.locator('[data-thresholds=""]').screenshot({ path: `${P}${name}-field-${theme}.png` });
          const cards = d.getByRole('group', { name: /^Override \d/ });
          for (let i = 0; i < (await cards.count()); i++) { await cards.nth(i).scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await cards.nth(i).screenshot({ path: `${P}${name}-card${String(i + 1)}-${theme}.png` }); }
        }
        await deleteBoard(request, uid);
      });
  });
