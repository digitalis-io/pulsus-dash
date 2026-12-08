/**
 * `e2e:board-near-lead` (#656, follow-up of #652): an off-screen panel's placeholder renders the
 * panel when it comes within one viewport **height** of the viewport, on non-square viewports. The
 * near observer's `rootMargin` is `100% 0px`; the browser resolves the top and bottom percentages
 * against the root's height, so the lead is the viewport height, not its width. On a narrow window
 * (600 × 1000) a width-based lead would be 600 px and the panel 952 px below would stay a
 * placeholder; on a wide one (2400 × 800) it would be 2400 px and the panel 848 px below would
 * render. Chromium only.
 */
import { expect, test, type Page } from '@playwright/test';
import { HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { createBoard, deleteBoard, type PanelInput } from './boardApi.ts';

/** How far inside or outside the lead the panel's top is placed, in px. */
const SLACK = 48;

const panels: PanelInput[] = [
  { id: 'p-top', title: 'Top', text: 'up', grid: [0, 0, 12, 4] },
  { id: 'p-far', title: 'Far', text: 'up', grid: [0, 200, 12, 4] },
];

const far = (page: Page) => page.locator('[data-panel="p-far"]');

/** Lets the observer report and React commit: three frames. */
const settle = (page: Page): Promise<void> =>
  page.evaluate(
    () =>
      new Promise<void>((done) => {
        let n = 3;
        const tick = (): void => {
          n -= 1;
          if (n === 0) done();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
  );

/** Scrolls the document so the far panel's top is `below` px under the viewport's bottom edge. */
async function placeFar(page: Page, below: number): Promise<void> {
  await far(page).evaluate((el, b) => {
    const top = el.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: top - window.innerHeight - b, behavior: 'instant' });
  }, below);
  await settle(page);
}

test.describe('e2e:board-near-lead', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'chromium', 'chromium only (#656)');
  });

  for (const viewport of [
    { width: 600, height: 1000 },
    { width: 2400, height: 800 },
  ]) {
    test(`the lead is one viewport height at ${String(viewport.width)}×${String(viewport.height)}`, async ({
      page,
      request,
    }) => {
      await page.setViewportSize(viewport);
      const uid = await createBoard(request, `Near lead ${crypto.randomUUID()}`, panels);
      try {
        await page.goto(`/t/demo/board/${uid}`);
        await expect(page.locator('[data-panel="p-top"]')).not.toHaveAttribute(
          'data-panel-placeholder',
        );
        await expect(far(page)).toHaveAttribute('data-panel-placeholder', 'p-far');
        const vh = await page.evaluate(() => window.innerHeight);
        expect(vh).toBe(viewport.height);

        // Just outside one viewport height below the viewport: still a placeholder.
        await placeFar(page, vh + SLACK);
        await expect(far(page)).toHaveAttribute('data-panel-placeholder', 'p-far');

        // Just inside: the panel renders.
        await placeFar(page, vh - SLACK);
        await expect(far(page)).not.toHaveAttribute('data-panel-placeholder');
        await expect(far(page)).toHaveCount(1);
      } finally {
        await deleteBoard(request, uid);
      }
    });
  }
});
