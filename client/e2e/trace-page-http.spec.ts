/**
 * `e2e:trace-page-http` (SRF-042, SRF-086, T04-020): the page of one trace through our server, over the made-up source. Each
 * named trace says word for word what it says on the stub: who held it, what stands out, the moment, and its steps. Of the two
 * that are made at random on each side the errors differ (`wide`), and where reading stops (`over`).
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { open } from './helpers.ts';

const id = (n: number): string => `7ace${String(n).padStart(28, '0')}`;
const path = (of: string): string =>
  `/t/demo/query/traceql/trace/${of}?from=now-1h&to=now&refresh=off`;

/** What the page says, but for what is read beside the trace: the usual durations. */
async function words(page: Page, url: string): Promise<string[]> {
  await open(page, url);
  await expect(page.getByRole('application')).toBeVisible({ timeout: 60_000 });
  // The body has ended: only then the logs are looked for.
  await expect(page.getByRole('button', { name: /^Logs of this moment/ }).first()).toBeVisible();
  const main = page.locator('main');
  const finds = page.getByRole('group', { name: 'What stands out' }).getByRole('button');
  await page.waitForTimeout(500);
  const chain = page.getByRole('region', { name: 'At this moment' });
  const facts = (
    await main.getByText(/steps in|steps,|steps shown|1 step in/).allTextContents()
  ).slice(0, 1);
  await page.keyboard.press('Shift+T');
  const rows = page.getByRole('grid', { name: 'Steps of the trace' }).getByRole('row');
  await expect(rows.nth(1)).toBeVisible();
  return [
    (await main.getByRole('heading', { level: 2 }).first().textContent()) ?? '',
    ...facts,
    ...(await finds.allTextContents()),
    (await chain.textContent()) ?? '',
    ...(await rows.allTextContents()),
  ];
}

test.describe('e2e:trace-page-http', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.setTimeout(120_000);

  for (const n of [1, 3, 4, 5, 6, 8])
    test(`trace ${String(n)} says the same as on the stub`, async ({ page }) => {
      const stub = await words(page, path(id(n)));
      expect(await words(page, HTTP_BFF + path(id(n)))).toEqual(stub);
    });

  test('100,000 steps: the same sentence as on the stub', async ({ page }) => {
    const [stub, facts] = await words(page, path(id(2)));
    expect((await words(page, HTTP_BFF + path(id(2)))).slice(0, 2)).toEqual([stub, facts]);
  });

  test('over the limits: at least so many, and nobody is named', async ({ page }) => {
    const [said, facts] = await words(page, HTTP_BFF + path(id(7)));
    expect(said).toMatch(
      /^At least 1\d\d,\d{3} steps\. Too large to read whole, so nobody is named\.$/,
    );
    expect(facts).toMatch(/^100,000 of at least [\d,]+ steps shown, in /);
  });

  test('an id that the source doesn’t have', async ({ page }) => {
    await open(page, HTTP_BFF + path('0123456789abcdef'));
    await expect(page.getByText('There is no trace with this id')).toBeVisible();
  });
});
