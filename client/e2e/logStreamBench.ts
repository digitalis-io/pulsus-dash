/**
 * The dev-only log stream harness (`/t/demo/dev/log-stream`, plan #66 Part B, B.2) as the e2e
 * specs drive it: the config set before the page loads, `window.__logStreamBench`, and "at rest"
 * (no change of a list's `data-log-index` or `data-log-offset` for 300 ms, #379).
 */
import { expect, type Page } from '@playwright/test';
import { waitReady } from './helpers.ts';

export const BENCH_URL = '/t/demo/dev/log-stream';

export interface BenchConfig {
  readonly total: number;
  readonly prefillTo: number;
  readonly capEntries: number;
  readonly latencyMs: number;
  readonly wrap?: boolean;
  readonly lineLength?: number;
  readonly wrapEstimate?: 'bound' | 'row';
  /** The entries' levels: `synth` (default, i % 7); `band`: errors every second entry in
   *  700 000–720 000 and at 25 000 + k × 50 000 elsewhere, info otherwise; `bands`: the golden
   *  page's bands (T26 §10). */
  readonly errors?: 'synth' | 'band' | 'bands';
  /** The minimap column at first (default true). */
  readonly minimap?: boolean;
  /** Prettify JSON at first (default false; Display › Prettify JSON toggles it, #370). */
  readonly prettify?: boolean;
  /** Each synth line (and its level) `repeat` times in a row (#372, `e2e:log-dedupe`). */
  readonly repeat?: number;
  /** Dedupe at first (default `off`; Display › Dedupe changes it, #372). */
  readonly dedupe?: 'off' | 'exact' | 'numbers' | 'signature';
  /** `log-json` (#369): JSON, logfmt and plain lines in turn; `log-dedupe` (#372): runs of equal
   *  and similar lines; `log-patterns` (#376): Show › Patterns on the patterns fixture;
   *  `log-patterns-loaded` (#377): lines of 240 templates, the loaded source's statuses. */
  readonly page?:
    'log-json' | 'log-dedupe' | 'log-patterns' | 'log-patterns-loaded' | 'log-own-time';
  /** As on a phone; default false. */
  readonly compact?: boolean;
  /** Filter lines text at first (#729); default none. */
  readonly filter?: string;
  /** Context lines at first, with `filter` (#729); default None. */
  readonly context?: 0 | 2 | 5 | 10;
  /** With `page: 'log-json'` (#379): entry `i % 10 === 3` is a 150-key object. */
  readonly jsonWide?: boolean;
  /** #379: the stream in a 400 px box over 2 000 px of filler, so the page scrolls. */
  readonly chain?: boolean;
}

export const MAX_ENTRIES = 1_000_000;

export interface TopRow {
  readonly ord: number;
  readonly top: number;
}

export interface BenchState {
  readonly firstOrd: number;
  readonly endOrd: number;
  readonly held: number;
  readonly tail: string;
  readonly calls: number;
}

/** The shown list's position: its top row's index, the pixels of it above the top and its
 *  ordinal (null on a sentinel of the derived list). */
export interface Position {
  readonly index: number;
  readonly offset: number;
  readonly ord: number | null;
}

/** One frame of the list's loop (`FrameSample`) and `jump`: the screen-y change of the previous
 *  frame's top row plus `moved` (0 when nothing moved but what was meant), null if unmounted;
 *  `scriptMs`: the frame's script from its start to the sample (input, layout, pool update; #380). */
export interface FrameRecord {
  readonly t: number;
  readonly input: number;
  readonly moved: number;
  readonly clamped: boolean;
  readonly wheelTs: readonly number[];
  readonly jump: number | null;
  readonly scriptMs: number;
}

declare global {
  interface Window {
    __logStreamBenchConfig?: Partial<BenchConfig>;
    __logStreamBench?: {
      scrollToOrd(ord: number): void;
      loadTail(): Promise<void>;
      state(): BenchState;
      topRow(): TopRow | null;
      position(): Position | null;
      scrollBy(dy: number): void;
      markFrames(): void;
      frames(): FrameRecord[] | null;
      showControl(on: boolean): void;
    };
    __lastScrollAt?: number;
  }
}

/** Sets the config, opens the harness and waits for the prefill; then records scroll times. */
/** `config` is merged over the harness's default config (B.2). */
export async function openBench(
  page: Page,
  config: Partial<BenchConfig>,
  timeout = 90_000,
): Promise<void> {
  await page.addInitScript((c) => {
    window.__logStreamBenchConfig = c;
  }, config);
  await page.goto(BENCH_URL);
  await waitReady(page, BENCH_URL);
  await page.locator('[data-prefilled="true"]').waitFor({ timeout });
  await page.evaluate(() => {
    window.__lastScrollAt = performance.now();
    new MutationObserver(() => {
      window.__lastScrollAt = performance.now();
    }).observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-log-index', 'data-log-offset'],
    });
  });
}

/** Waits until no list's position changes for 300 ms. */
export async function atRest(page: Page): Promise<void> {
  await page.waitForFunction(
    () => performance.now() - (window.__lastScrollAt ?? 0) >= 300,
    undefined,
    { polling: 50, timeout: 30_000 },
  );
}

export const state = (page: Page): Promise<BenchState> =>
  page.evaluate(() => {
    const b = window.__logStreamBench;
    if (b === undefined) throw new Error('no harness');
    return b.state();
  });

export const topRow = (page: Page): Promise<TopRow | null> =>
  page.evaluate(() => window.__logStreamBench?.topRow() ?? null);

export const position = (page: Page): Promise<Position | null> =>
  page.evaluate(() => window.__logStreamBench?.position() ?? null);

/** Moves the shown list by `dy` px at once (no glide). */
export async function scrollBy(page: Page, dy: number): Promise<void> {
  await page.evaluate((d) => {
    window.__logStreamBench?.scrollBy(d);
  }, dy);
}

/** Starts recording the list's frames (`frames` reads them). */
export async function markFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__logStreamBench?.markFrames();
  });
}

export const frames = (page: Page): Promise<FrameRecord[]> =>
  page.evaluate(() => window.__logStreamBench?.frames() ?? []);

/** Frames in which input could not move a list that could move (T26-069). */
export const stallsOf = (fs: readonly FrameRecord[]): number =>
  fs.filter((f) => f.input !== 0 && f.moved === 0 && !f.clamped).length;

export async function scrollToOrd(page: Page, ord: number): Promise<void> {
  await page.evaluate((o) => {
    window.__logStreamBench?.scrollToOrd(o);
  }, ord);
}

/** The centre of the scroller (or of `selector`), for wheel and gesture input. */
export async function centre(
  page: Page,
  selector = '[data-log-scroller]',
): Promise<{ x: number; y: number }> {
  const box = await page.locator(selector).boundingBox();
  if (box === null) throw new Error('no scroller box');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export async function wheel(page: Page, dy: number): Promise<void> {
  const c = await centre(page);
  await page.mouse.move(c.x, c.y);
  await page.mouse.wheel(0, dy);
}

export function expectSameTop(a: TopRow | null, b: TopRow | null, what: string): void {
  expect(a, `${what}: top row before`).not.toBeNull();
  expect(b, `${what}: top row after`).not.toBeNull();
  expect(b?.ord, `${what}: ordinal`).toBe(a?.ord);
  expect(Math.abs((b?.top ?? 0) - (a?.top ?? 0)), `${what}: offset`).toBeLessThanOrEqual(1);
}

/** The list's height and every mounted row's height and `.line` box. */
export const rowBoxes = (page: Page) =>
  page.evaluate(() => {
    const list = document.querySelector<HTMLElement>('[data-log-rows]');
    const rows = [...document.querySelectorAll<HTMLElement>('[data-log-row]')].map((r) => {
      const line = r.querySelector<HTMLElement>('[data-log-line]');
      const lh = line === null ? 0 : parseFloat(getComputedStyle(line).lineHeight);
      return {
        ord: Number(r.dataset['ord']),
        height: r.getBoundingClientRect().height,
        scrollHeight: line?.scrollHeight ?? 0,
        clientHeight: line?.clientHeight ?? 0,
        lines: line === null || lh === 0 ? 0 : line.scrollHeight / lh,
        text: line?.textContent.length ?? 0,
      };
    });
    return { listHeight: list?.getBoundingClientRect().height ?? 0, rows };
  });
