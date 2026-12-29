/**
 * The board of `e2e:board-legend-beside` and `golden:legend-beside` (#888 part D3): its answers are made in the page's
 * route, so a refresh can bring longer values and more series.
 */
import { expect, type Locator, type Page } from '@playwright/test';

export const FROM = Date.UTC(2026, 0, 1);
export const TO = FROM + 3_600_000;

export const boardUrl = (uid: string): string =>
  `/t/demo/board/${uid}?from=${encodeURIComponent(new Date(FROM).toISOString())}&to=${encodeURIComponent(new Date(TO).toISOString())}&refresh=off`;

export const panel = (page: Page, title: string): Locator =>
  page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: title, exact: true }) });

/** What the next answers hold: a series for each name, whose values are `scale` times a wave around its number. */
export interface Answer {
  names: readonly string[];
  scale: number;
  /** The key of the series `i`; absent: its number. */
  keyOf?: (i: number) => string;
  /** The series come last to first. */
  turned?: boolean;
}

interface RangeBody {
  query: string;
  from: number;
  to: number;
  step_ms: number;
}

/** Answers every PromQL range query of `page` from `now()`. */
export async function answerWith(page: Page, now: (query: string) => Answer): Promise<void> {
  await page.route('**/api/dash/v1/query/promql/range**', async (route) => {
    const b = route.request().postDataJSON() as RangeBody;
    const step = b.step_ms;
    const start = Math.floor(b.from / step) * step;
    const end = Math.ceil(b.to / step) * step;
    const timestamps: number[] = [];
    for (let t = start; t <= end; t += step) timestamps.push(t);
    const { names, scale, keyOf, turned } = now(b.query);
    const frames = names.map((pod, i) => ({
      key: keyOf?.(i) ?? (i + 1).toString(16).padStart(16, '0'),
      labels: { pod },
      timestamps,
      values: timestamps.map((t) => scale * (10 + 3 * i + 2 * Math.sin(t / 7e5 + i))),
    }));
    if (turned === true) frames.reverse();
    await route.fulfill({
      json: {
        planned: {
          query: b.query,
          expanded: b.query,
          bytes: b.query.length,
          value_type: 'matrix',
          rate_candidate: false,
          rate_applied: false,
          histogram: false,
          step_ms: step,
        },
        start,
        end,
        step,
        frames,
        completeness: { truncated: false, warnings: [], infos: [] },
      },
    });
  });
}

/** Every panel of the board has drawn. */
export async function drawn(page: Page, panels: number): Promise<void> {
  await expect(page.locator('[data-panel] [data-frame-ready="true"]')).toHaveCount(panels, {
    timeout: 15_000,
  });
}
