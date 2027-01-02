/**
 * `e2e:silence-block` (ALR-078): the silence in the week of its form can be taken hold of however thin it is drawn: late in the
 * day, in a low window and by touch. Stub, at a fixed time.
 */
import { expect, test, type Page } from '@playwright/test';
import { open } from './helpers.ts';

/** What a press takes hold of in each row of pixels around the block, at its middle: the block, or its grip. */
const around = (page: Page) =>
  page.getByRole('slider').evaluate((block) => {
    const r = block.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const rows: { y: number; grip: boolean }[] = [];
    for (let y = Math.round(r.top) - 40; y < r.bottom + 40; y += 1) {
      const at = document.elementFromPoint(x, y);
      if (at !== null && block.contains(at)) {
        rows.push({ y, grip: at.closest('[data-edge]') !== null });
      }
    }
    const day = block.parentElement?.getBoundingClientRect();
    return { x, rows, height: r.height, width: r.width, day: day?.height ?? 0, end: day?.bottom };
  });

const AT = {
  'late in the evening': Date.UTC(2027, 0, 1, 23, 20),
  'at noon': Date.UTC(2027, 0, 1, 12, 10),
  'after midnight': Date.UTC(2027, 0, 2, 0, 1),
} as const;

for (const [when, now] of Object.entries(AT)) {
  for (const by of ['mouse', 'touch'] as const) {
    test(`${when}, in a low window, by ${by}`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 720 });
      await open(page, '/t/demo/alerts/silences/new', now);
      await page.getByRole('radio', { name: 'Weekly' }).click();
      const block = page.getByRole('slider');
      const before = (await block.getAttribute('aria-valuetext')) ?? '';
      expect(await block.getAttribute('title')).toBe(before);

      const { x, rows, height, width, day } = await around(page);
      // No higher than its time is, within the day, and with room to take hold of it.
      expect(height).toBeLessThanOrEqual(Math.max(day / 24, 6) + 1);
      expect(rows.length).toBeGreaterThanOrEqual(23);
      const grip = rows.filter((r) => r.grip);
      expect(grip.length).toBeGreaterThan(3);
      expect(grip.length).toBeLessThanOrEqual(rows.length / 3);

      const touch = by === 'touch' ? await page.context().newCDPSession(page) : null;
      const drag = async (x: number, y: number, dx: number, dy: number): Promise<void> => {
        if (touch === null) {
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + dx, y + dy, { steps: 8 });
          await page.mouse.up();
          return;
        }
        const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', part: number) =>
          touch.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: type === 'touchEnd' ? [] : [{ x: x + dx * part, y: y + dy * part }],
          });
        await send('touchStart', 0);
        for (let i = 1; i <= 8; i += 1) await send('touchMove', i / 8);
        await send('touchEnd', 1);
      };
      // By its middle it moves, and is as long as before.
      const times = (text: string): string[] => text.match(/\d\d:\d\d/g) ?? [];
      await drag(x, rows[Math.floor(rows.length / 2)]?.y ?? 0, width * 2, 0);
      await expect(block).not.toHaveAttribute('aria-valuetext', /^Today/);
      const moved = (await block.getAttribute('aria-valuetext')) ?? '';
      expect(times(moved)).toEqual(times(before));
      // By its lower edge only its end goes.
      const next = await around(page);
      const edge = next.rows.find((r) => r.grip)?.y ?? 0;
      await drag(next.x, edge, 0, -next.day / 48);
      await expect(block).not.toHaveAttribute('aria-valuetext', moved);
      const shorter = times((await block.getAttribute('aria-valuetext')) ?? '');
      expect(shorter[0]).toBe(times(before)[0]);
      expect(shorter[1]).not.toBe(times(before)[1]);
    });
  }
}
