/** Reading the colours of a chart and its legend off the page (`e2e:series-colour`, `e2e:distinct-colours`). */
import type { Locator, Page } from '@playwright/test';

/** The colour of a token on the page, as `r,g,b`. */
export const token = (page: Page, name: string): Promise<string> =>
  page.evaluate((n) => {
    const el = document.createElement('i');
    el.style.setProperty('color', `var(${n})`);
    document.body.append(el);
    const c = getComputedStyle(el).color;
    el.remove();
    return (c.match(/\d+/g) ?? []).slice(0, 3).join(',');
  }, name);

/** How many pixels of the chart of `p` are about the colour `rgb`. */
export async function pixels(page: Page, p: Locator, rgb: string): Promise<number> {
  const shot = await p.locator('[data-chart-frame]').screenshot();
  return page.evaluate(
    async ([b64, want]) => {
      const bytes = Uint8Array.from(atob(b64 ?? ''), (c) => c.charCodeAt(0));
      const img = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
      const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d');
      if (ctx === null) throw new Error('no 2d');
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, img.width, img.height).data;
      const [r = 0, g = 0, b = 0] = (want ?? '').split(',').map(Number);
      let n = 0;
      for (let i = 0; i < d.length; i += 4)
        if (
          Math.abs((d[i] ?? 0) - r) < 12 &&
          Math.abs((d[i + 1] ?? 0) - g) < 12 &&
          Math.abs((d[i + 2] ?? 0) - b) < 12
        )
          n += 1;
      return n;
    },
    [shot.toString('base64'), rgb],
  );
}
export const rowColour = (p: Locator, name: string): Promise<string> =>
  p
    .locator('[data-row-button]')
    .filter({ hasText: name })
    .first()
    .locator('[data-swatch]')
    .evaluate((el) =>
      (getComputedStyle(el).backgroundColor.match(/\d+/g) ?? []).slice(0, 3).join(),
    );
