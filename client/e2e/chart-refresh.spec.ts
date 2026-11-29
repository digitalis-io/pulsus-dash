/**
 * `e2e:chart-refresh` (the refresh follow) on the stub board b-1 with a 10 s auto-refresh over the
 * last 5 minutes: when the clock moves on and the refresh fires, the line chart glides to the new
 * window (frames drawn at windows between the old and the new one, in order), and every animation
 * frame from before the tick to after the glide shows the lines: no blank canvas, no pending text,
 * no shimmer and the panel never leaves its frame state. Under reduced motion the chart cuts.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { seriesPalette } from '../src/styles/tokens.ts';
import { open, T } from './helpers.ts';

const MIN = 60_000;
const SHIFT = 10_000;
const URL = '/t/demo/board/b-1?from=now-5m&to=now&refresh=10s';

interface Sample {
  readonly view: string | null;
  /** Canvas pixels in a series colour. */
  readonly ink: number;
  readonly pending: boolean;
  readonly shimmer: boolean;
  readonly state: string | null;
}

function lineFrame(page: Page): Locator {
  return page.locator('[data-chart-frame]', {
    has: page.getByRole('slider', { name: 'Crosshair: Request rate', exact: true }),
  });
}

/** Records one sample per animation frame of the line panel until `__stop` is called. */
async function sample(frame: Locator): Promise<void> {
  await frame.evaluate(
    (host, palette) => {
      const panel = host.closest('[data-panel-state]');
      const colours = palette.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
      const samples: Sample[] = [];
      let on = true;
      const inkOf = (): number => {
        const c = host.querySelector('canvas');
        const ctx = c?.getContext('2d');
        if (c === null || ctx === null || ctx === undefined) return 0;
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let n = 0;
        for (let i = 0; i < d.length; i += 4 * 3) {
          const r = d[i] ?? 0;
          const g = d[i + 1] ?? 0;
          const b = d[i + 2] ?? 0;
          if (
            colours.some(
              ([cr = 0, cg = 0, cb = 0]) =>
                Math.abs(r - cr) + Math.abs(g - cg) + Math.abs(b - cb) < 60,
            )
          )
            n++;
        }
        return n;
      };
      const tick = (): void => {
        if (!on) return;
        samples.push({
          view: (host as HTMLElement).dataset['view'] ?? null,
          ink: inkOf(),
          pending: host.querySelector('[data-chart-pending]') !== null,
          shimmer: panel?.querySelector('[data-shimmer]') != null,
          state: panel?.getAttribute('data-panel-state') ?? null,
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      const w = window as unknown as { __samples: Sample[]; __stop: () => void };
      w.__samples = samples;
      w.__stop = () => {
        on = false;
      };
    },
    seriesPalette.dark as unknown as string[],
  );
}

const samples = (page: Page): Promise<Sample[]> =>
  page.evaluate(() => (window as unknown as { __samples: Sample[] }).__samples);

const viewOf = (s: Sample): [number, number] =>
  (s.view ?? 'NaN:NaN').split(':').map(Number) as [number, number];

async function refreshOnce(page: Page): Promise<Sample[]> {
  const frame = lineFrame(page);
  await expect(frame).toHaveAttribute('data-frame-ready', 'true');
  await expect(frame).toHaveAttribute('data-view', `${String(T - 5 * MIN)}:${String(T)}`);
  await sample(frame);
  // The clock moves on; the next 10 s tick resolves `now` there.
  await page.clock.setFixedTime(T + SHIFT);
  await expect(frame).toHaveAttribute(
    'data-view',
    `${String(T + SHIFT - 5 * MIN)}:${String(T + SHIFT)}`,
    { timeout: 20_000 },
  );
  // A few frames after the glide ended.
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    (window as unknown as { __stop: () => void }).__stop();
  });
  return samples(page);
}

test.describe('e2e:chart-refresh', () => {
  test.use({ viewport: { width: 1440, height: 1600 } });

  test('a refresh glides with no blank frame', async ({ page }) => {
    test.setTimeout(60_000);
    await open(page, URL);
    const all = await refreshOnce(page);
    expect(all.length).toBeGreaterThan(30);
    for (const s of all) {
      expect(s.ink, `ink at ${String(s.view)}`).toBeGreaterThan(20);
      expect(s.pending).toBe(false);
      expect(s.shimmer).toBe(false);
      expect(s.state).toBe('frame');
    }
    const from = all.map((s) => viewOf(s)[0]);
    // The glide: frames at windows strictly between the old and the new one, never backwards.
    const between = new Set(from.filter((f) => f > T - 5 * MIN && f < T + SHIFT - 5 * MIN));
    expect(between.size, 'frames drawn between the windows').toBeGreaterThan(2);
    for (let i = 1; i < from.length; i++) {
      expect(from[i] ?? NaN).toBeGreaterThanOrEqual(from[i - 1] ?? NaN);
    }
    // The width is kept on the way: a pan, not a zoom.
    for (const s of all) {
      const [f, t] = viewOf(s);
      expect(t - f).toBeCloseTo(5 * MIN, 0);
    }
  });

  test('reduced motion cuts on a refresh', async ({ page }) => {
    test.setTimeout(60_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, URL);
    const all = await refreshOnce(page);
    for (const s of all) {
      const [f] = viewOf(s);
      expect([T - 5 * MIN, T + SHIFT - 5 * MIN]).toContain(f);
      expect(s.ink).toBeGreaterThan(20);
    }
  });
});
