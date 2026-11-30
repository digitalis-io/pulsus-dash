/**
 * `golden:interim-gallery` (plan #58 §5, T05 §0): the twenty-five interim Canvas 2D gallery charts in
 * both themes, compared with committed baselines, and `golden:greyscale` (VIZ-067, plan #173 Part 2):
 * the five bar charts and the stat grid (#174) with the canvas in greyscale, told apart without
 * colour, and the three pies whole, legend included (#175). Chromium only; the
 * baselines are generated in the pinned e2e container (`PW_UPDATE_GOLDENS=1`).
 */
import { expect, test, type Page } from '@playwright/test';
import {
  BARCHART_IDS,
  frame,
  PIE_IDS,
  GREYSCALE_STAT_IDS,
  GALLERY_IDS,
  GALLERY_URL,
  galleryReady,
  open,
  waitReady,
} from './helpers.ts';

async function compare(page: Page, theme: string): Promise<void> {
  // Soft: one run reports every frame that differs.
  for (const id of GALLERY_IDS) {
    await expect.soft(frame(page, id)).toHaveScreenshot(`gallery-${id}-${theme}.png`);
  }
}

for (const theme of ['dark', 'light'] as const) {
  test(`golden:interim-gallery ${theme}`, async ({ page }) => {
    await page.addInitScript((t) => {
      localStorage.setItem('pulsus-dash.theme', t);
    }, theme);
    await open(page, GALLERY_URL);
    await galleryReady(page);
    await compare(page, theme);
    // A second seeded run draws the same pixels.
    await page.reload();
    await waitReady(page, GALLERY_URL);
    await galleryReady(page);
    await compare(page, theme);
  });
}

test('golden:greyscale', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pulsus-dash.theme', 'dark');
  });
  await open(page, GALLERY_URL);
  await galleryReady(page);
  // Through CSSOM: the page's CSP (style-src 'self') blocks an injected style tag.
  await page.evaluate(() => {
    for (const c of document.querySelectorAll('canvas')) c.style.filter = 'grayscale(1)';
  });
  for (const id of [...BARCHART_IDS, ...GREYSCALE_STAT_IDS]) {
    await expect.soft(frame(page, id)).toHaveScreenshot(`gallery-${id}-greyscale.png`);
  }
  // The pies whole (#175): every wedge's pattern matches a named legend swatch, without colour.
  for (const id of PIE_IDS) {
    const entry = page.locator(`[data-gallery-id="${id}"]`);
    await page.evaluate((i) => {
      for (const el of document.querySelectorAll(`[data-gallery-id="${i}"]`)) {
        (el as HTMLElement).style.filter = 'grayscale(1)';
      }
    }, id);
    await expect.soft(entry).toHaveScreenshot(`gallery-${id}-whole-greyscale.png`);
  }
});

/**
 * `golden:gallery` (amended, plan #234 Part 3 §5; VIZ-069, VIZ-067): the geomap gallery pages
 * `geomap-markers` (G), `geomap-groups` (H) and `geomap-states` (G with thresholds, colour by group
 * and by state), each frame in dark, light and greyscale (dark with the canvas in greyscale).
 */
const GEO_PAGES: Readonly<Record<string, readonly string[]>> = {
  'geomap-markers': ['geomap-markers'],
  'geomap-groups': ['geomap-groups'],
  'geomap-states': ['geomap-states-group', 'geomap-states-state'],
};

for (const [page, ids] of Object.entries(GEO_PAGES)) {
  for (const theme of ['dark', 'light', 'greyscale'] as const) {
    test(`golden:gallery ${page} ${theme}`, async ({ page: p }) => {
      await p.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t === 'light' ? 'light' : 'dark');
      }, theme);
      await open(p, `/t/demo/dev/geo?page=${page}`);
      const frames = p.locator('[data-geo-gallery] [data-chart-frame][data-frame-ready="true"]');
      await expect(frames).toHaveCount(ids.length);
      if (theme === 'greyscale') {
        await p.evaluate(() => {
          for (const c of document.querySelectorAll('canvas')) c.style.filter = 'grayscale(1)';
        });
      }
      for (const id of ids) {
        await expect
          .soft(p.locator(`[data-geo-gallery="${id}"] [data-chart-frame]`))
          .toHaveScreenshot(`${id}-${theme}.png`);
      }
    });
  }
}

/**
 * The whole map host of `geomap-groups` (H) per theme (review r1): the surface, the legend and the
 * coverage meter, so their look is covered as well as the canvas.
 */
for (const theme of ['dark', 'light', 'greyscale'] as const) {
  test(`golden:gallery geomap-groups-panel ${theme}`, async ({ page: p }) => {
    await p.addInitScript((t) => {
      localStorage.setItem('pulsus-dash.theme', t === 'light' ? 'light' : 'dark');
    }, theme);
    await open(p, '/t/demo/dev/geo?page=geomap-groups');
    await expect(
      p.locator('[data-geo-gallery] [data-chart-frame][data-frame-ready="true"]'),
    ).toHaveCount(1);
    await expect(p.locator('[data-geo-legend] button')).toHaveCount(8);
    if (theme === 'greyscale') {
      await p.evaluate(() => {
        for (const c of document.querySelectorAll('canvas')) c.style.filter = 'grayscale(1)';
      });
    }
    await expect
      .soft(p.locator('[data-geo-gallery="geomap-groups"] [data-geomap]'))
      .toHaveScreenshot(`geomap-groups-panel-${theme}.png`);
  });
}

/**
 * `golden:interim-gallery` and `golden:greyscale` for the state timeline (#170, T21 §10): the
 * `state-timeline-states`, `-categories` and `-narrow` entries of `/dev/states` in both themes,
 * and in greyscale, where every state and category stays distinct by glyph and pattern.
 */
const STATE_IDS = ['state-timeline-states', 'state-timeline-categories', 'state-timeline-narrow'];
const STATES_URL = `/t/demo/dev/states?from=${encodeURIComponent('2026-11-19T12:00:00.000Z')}&to=${encodeURIComponent('2026-11-19T13:00:00.000Z')}&refresh=off`;

async function statesReady(page: Page): Promise<void> {
  await expect(
    page.locator('[data-state-gallery] [data-chart-frame][data-frame-ready="true"]'),
  ).toHaveCount(4);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(
    () =>
      new Promise<void>((r) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            r();
          });
        });
      }),
  );
}

for (const theme of ['dark', 'light'] as const) {
  test(`golden:interim-gallery states ${theme}`, async ({ page }) => {
    await page.addInitScript((t) => {
      localStorage.setItem('pulsus-dash.theme', t);
    }, theme);
    await open(page, STATES_URL);
    await statesReady(page);
    for (const id of STATE_IDS) {
      await expect.soft(frame(page, id)).toHaveScreenshot(`gallery-${id}-${theme}.png`);
    }
  });
}

test('golden:greyscale states', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('pulsus-dash.theme', 'dark');
  });
  await open(page, STATES_URL);
  await statesReady(page);
  await page.evaluate(() => {
    for (const c of document.querySelectorAll('canvas')) c.style.filter = 'grayscale(1)';
  });
  for (const id of STATE_IDS) {
    await expect.soft(frame(page, id)).toHaveScreenshot(`gallery-${id}-greyscale.png`);
  }
});

/**
 * `golden:gallery` and `golden:interim-gallery` (#415; T22 §4.7.11, VIZ-101): the bar gauge pages
 * `bargauge-lcd` (2 000 hosts in percent, watch 80 and failing 90, worst first) and
 * `bargauge-gradient` (the threshold ramp, and a vertical gauge in series colours), each in dark,
 * light and greyscale (dark with the canvas in greyscale: the states differ by glyph). The bar
 * gauge has no engine marks yet (#69), so both gates draw on Canvas 2D (ADR-0047).
 */
const GAUGE_PAGES: Readonly<Record<string, readonly string[]>> = {
  'bargauge-lcd': ['bargauge-lcd'],
  'bargauge-gradient': ['bargauge-gradient', 'bargauge-gradient-vertical'],
};

for (const [page, ids] of Object.entries(GAUGE_PAGES)) {
  for (const theme of ['dark', 'light', 'greyscale'] as const) {
    test(`golden:gallery ${page} ${theme}`, async ({ page: p }) => {
      await p.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t === 'light' ? 'light' : 'dark');
      }, theme);
      await open(p, `/t/demo/dev/bargauge?page=${page}`);
      const frames = p.locator('[data-gauge-gallery] [data-chart-frame][data-frame-ready="true"]');
      await expect(frames).toHaveCount(ids.length);
      if (theme === 'greyscale') {
        await p.evaluate(() => {
          for (const c of document.querySelectorAll('canvas')) c.style.filter = 'grayscale(1)';
        });
      }
      for (const id of ids) {
        await expect
          .soft(p.locator(`[data-gauge-gallery="${id}"] [data-chart-frame]`))
          .toHaveScreenshot(`${id}-${theme}.png`);
      }
    });
  }
}

/**
 * `golden:gallery` and `golden:interim-gallery` (#431; T22 §4.8.5, VIZ-096, VIZ-097): the gauge
 * and bullet pages `gauge` (one disk with its band ring and baseline tick), `gauge-grid` (nine
 * disks on one scale), `bullet` (one rate with its target and axis) and `bullet-grid` (six services
 * against a target), each in dark, light and greyscale (dark with the canvas in greyscale: bands and
 * states differ by glyph and alpha). Both gates draw on Canvas 2D until #69 adds an arc mark
 * (ADR-0057).
 */
for (const id of ['gauge', 'gauge-grid', 'bullet', 'bullet-grid'] as const) {
  for (const theme of ['dark', 'light', 'greyscale'] as const) {
    test(`golden:gallery ${id} ${theme}`, async ({ page }) => {
      await page.addInitScript((t) => {
        localStorage.setItem('pulsus-dash.theme', t === 'light' ? 'light' : 'dark');
      }, theme);
      await open(page, `/t/demo/dev/gauges?page=${id}`);
      const frame = page.locator(`[data-gauge-tiles="${id}"] [data-chart-frame]`);
      await expect(frame).toHaveAttribute('data-frame-ready', 'true');
      if (theme === 'greyscale') {
        await page.evaluate(() => {
          for (const c of document.querySelectorAll('canvas')) c.style.filter = 'grayscale(1)';
        });
      }
      await expect.soft(frame).toHaveScreenshot(`${id}-${theme}.png`);
    });
  }
}
