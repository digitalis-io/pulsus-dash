/**
 * `e2e:chart-refresh` (the refresh follow) on the stub board b-1 with a 10 s auto-refresh.
 *
 * Over the last 5 minutes: when the clock moves on and the refresh fires, the line chart glides to
 * the new window (frames drawn at windows between the old and the new one, in order), and every
 * animation frame from before the tick to after the glide shows the lines up to the plot's right
 * edge: no blank canvas, no empty strip at the right, no pending text, no shimmer and the panel
 * never leaves its frame state. The stat tile (Error ratio) glides its sparkline the same way and
 * counts to its new number (the number's pixels change over several frames), and its threshold text
 * and chip crossfade their colour over `motion.range-follow`.
 *
 * Over a fixed range: the refresh moves no window; the new answer (the stub's values scaled by
 * `pulsus-dash.stub.valueScale`) eases the line's value axis through values between the old and the
 * new one, the window stays where it is, and the stat counts. Under reduced motion both cut.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { colour, seriesPalette } from '../src/styles/tokens.ts';
import { open, T } from './helpers.ts';

const MIN = 60_000;
const SHIFT = 10_000;
const URL = '/t/demo/board/b-1?from=now-5m&to=now&refresh=10s';
const FIXED = `/t/demo/board/b-1?from=${new Date(T - 5 * MIN).toISOString()}&to=${new Date(T).toISOString()}&refresh=10s`;
/** The stub's test hook: every value it makes up is multiplied by this. */
const SCALE_KEY = 'pulsus-dash.stub.valueScale';
/** The stat tile's head (value line and subline) above its sparkline, CSS px (`STAT_HEAD`). */
const STAT_HEAD = 72;

interface Sample {
  readonly view: string | null;
  readonly axis: string | null;
  /** Canvas pixels in a series colour, over the plot (a stat: its sparkline). */
  readonly ink: number;
  /** The same in the plot's rightmost 8 px: the lines reach the right edge (no gap opens). */
  readonly edge: number;
  /** A hash of the stat head's pixels (its number); 0 for a line chart. */
  readonly head: number;
  readonly pending: boolean;
  readonly shimmer: boolean;
  readonly state: string | null;
}

function lineFrame(page: Page): Locator {
  return page.locator('[data-chart-frame]', {
    has: page.getByRole('slider', { name: 'Crosshair: Request rate', exact: true }),
  });
}

function statPanel(page: Page): Locator {
  return page
    .locator('[data-panel]')
    .filter({ has: page.getByRole('heading', { level: 3, name: 'Error ratio', exact: true }) });
}

const statFrame = (page: Page): Locator => statPanel(page).locator('[data-chart-frame]');

/** Records one sample per animation frame of `frame` into `window[name]` until `stop`. */
async function sample(frame: Locator, name: string): Promise<void> {
  await frame.evaluate(
    (host, [palette, key, headH]) => {
      const panel = host.closest('[data-panel-state]');
      const colours = palette.map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
      const samples: Sample[] = [];
      /** The box sampled, CSS px: the crosshair slider's (a line chart), else under the head. */
      const box = (): { x: number; y: number; w: number; h: number } | null => {
        const plot = host.querySelector<HTMLElement>('[role="slider"]');
        if (plot !== null) {
          return {
            x: parseFloat(plot.style.left),
            y: parseFloat(plot.style.top),
            w: parseFloat(plot.style.width),
            h: parseFloat(plot.style.height),
          };
        }
        const c = host.querySelector('canvas');
        return c === null ? null : { x: 0, y: headH, w: c.clientWidth, h: c.clientHeight - headH };
      };
      const pixels = (x: number, y: number, w: number, h: number): Uint8ClampedArray | null => {
        const c = host.querySelector('canvas');
        const ctx = c?.getContext('2d');
        if (c === null || ctx === null || ctx === undefined) return null;
        const k = c.width / Math.max(1, c.clientWidth);
        const [x0, y0] = [Math.round(x * k), Math.round(y * k)];
        const [w0, h0] = [Math.round(w * k), Math.round(h * k)];
        if (!(w0 > 0) || !(h0 > 0)) return null;
        return ctx.getImageData(x0, y0, w0, h0).data;
      };
      /** Series-coloured pixels in the box's columns [from, to) (fractions of its width). */
      const inkOf = (from: number, to: number): number => {
        const b = box();
        if (b === null) return 0;
        const d = pixels(b.x + from * b.w, b.y, (to - from) * b.w, b.h);
        if (d === null) return 0;
        let n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i] ?? 0;
          const g = d[i + 1] ?? 0;
          const bl = d[i + 2] ?? 0;
          if (
            colours.some(
              ([cr = 0, cg = 0, cb = 0]) =>
                Math.abs(r - cr) + Math.abs(g - cg) + Math.abs(bl - cb) < 60,
            )
          )
            n++;
        }
        return n;
      };
      const edgeFrom = (): number => {
        const b = box();
        return b !== null && b.w > 8 ? 1 - 8 / b.w : 0;
      };
      /** FNV-1a over the stat head's pixels: one value per distinct number drawn. */
      const headHash = (): number => {
        if (host.querySelector('[role="slider"]') !== null) return 0;
        const c = host.querySelector('canvas');
        const d = c === null ? null : pixels(0, 0, c.clientWidth, headH);
        if (d === null) return 0;
        let h = 0x811c9dc5;
        for (let i = 0; i < d.length; i++) h = Math.imul(h ^ (d[i] ?? 0), 0x01000193) >>> 0;
        return h;
      };
      const w = window as unknown as Record<string, unknown> & { __stops?: (() => void)[] };
      let on = true;
      const tick = (): void => {
        if (!on) return;
        samples.push({
          view: (host as HTMLElement).dataset['view'] ?? null,
          axis: host.getAttribute('data-value-axis'),
          ink: inkOf(0, 1),
          edge: inkOf(edgeFrom(), 1),
          head: headHash(),
          pending: host.querySelector('[data-chart-pending]') !== null,
          shimmer: panel?.querySelector('[data-shimmer]') != null,
          state: panel?.getAttribute('data-panel-state') ?? null,
        });
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      w[key] = samples;
      (w.__stops ??= []).push(() => {
        on = false;
      });
    },
    // A stat's trend is drawn in the text colour of its filled tile (T22 §4.2).
    [
      name === 'stat'
        ? [colour.light['text-on-tint']]
        : (seriesPalette.dark as unknown as string[]),
      name,
      STAT_HEAD,
    ] as const,
  );
}

async function stop(page: Page): Promise<void> {
  await page.evaluate(() => {
    for (const s of (window as unknown as { __stops?: (() => void)[] }).__stops ?? []) s();
  });
}

const samples = (page: Page, name: string): Promise<Sample[]> =>
  page.evaluate((k) => (window as unknown as Record<string, Sample[]>)[k] ?? [], name);

const viewOf = (s: Sample): [number, number] =>
  (s.view ?? 'NaN:NaN').split(':').map(Number) as [number, number];

const axisMax = (s: Sample | undefined): number =>
  Number((s?.axis ?? '').split(',')[1] ?? Number.NaN);

const OLD = `${String(T - 5 * MIN)}:${String(T)}`;
const NEW = `${String(T + SHIFT - 5 * MIN)}:${String(T + SHIFT)}`;

async function setScale(page: Page, v: string): Promise<void> {
  await page.evaluate(
    ([k, s]) => {
      localStorage.setItem(k, s);
    },
    [SCALE_KEY, v] as const,
  );
}

/** Samples the line and the stat from before a relative refresh to after its glide. */
async function refreshOnce(page: Page, scale: string | null = null): Promise<Sample[][]> {
  const line = lineFrame(page);
  const stat = statFrame(page);
  for (const f of [line, stat]) {
    await expect(f).toHaveAttribute('data-frame-ready', 'true');
    await expect(f).toHaveAttribute('data-view', OLD);
  }
  await sample(line, 'line');
  await sample(stat, 'stat');
  if (scale !== null) await setScale(page, scale);
  // The clock moves on; the next 10 s tick resolves `now` there.
  await page.clock.setFixedTime(T + SHIFT);
  for (const f of [line, stat]) {
    await expect(f).toHaveAttribute('data-view', NEW, { timeout: 20_000 });
  }
  // A few frames after the glide ended.
  await page.waitForTimeout(400);
  await stop(page);
  return [await samples(page, 'line'), await samples(page, 'stat')];
}

/** Every frame shows its marks with no pending text, no shimmer and no state change. */
function steady(all: readonly Sample[], what: string): void {
  for (const s of all) {
    expect(s.ink, `${what} ink at ${String(s.view)}`).toBeGreaterThan(20);
    expect(s.pending, what).toBe(false);
    expect(s.shimmer, what).toBe(false);
    expect(s.state, what).toBe('frame');
  }
}

/** The glide: frames at windows strictly between the old and the new one, in order, same width. */
function glides(all: readonly Sample[], least: number, what: string): void {
  const from = all.map((s) => viewOf(s)[0]);
  const between = new Set(from.filter((f) => f > T - 5 * MIN && f < T + SHIFT - 5 * MIN));
  expect(between.size, `${what}: frames drawn between the windows`).toBeGreaterThanOrEqual(least);
  for (let i = 1; i < from.length; i++) {
    expect(from[i] ?? NaN).toBeGreaterThanOrEqual(from[i - 1] ?? NaN);
  }
  for (const s of all) {
    const [f, t] = viewOf(s);
    expect(t - f).toBeCloseTo(5 * MIN, 0);
  }
}

/** The distinct numbers the stat drew (its head's pixel hashes). */
const numbers = (all: readonly Sample[]): number => new Set(all.map((s) => s.head)).size;

/** The colour transition of the stat's threshold text and chip glyph. */
async function colourTransition(page: Page): Promise<string[]> {
  const p = statPanel(page);
  const of = (l: Locator): Promise<string> =>
    l.evaluate((el) => {
      const cs = getComputedStyle(el);
      return `${cs.transitionProperty} ${cs.transitionDuration}`;
    });
  return [
    await of(p.locator('[data-stat-threshold]')),
    await of(p.locator('[data-stat-chip] [data-state]')),
  ];
}

test.describe('e2e:chart-refresh', () => {
  test.use({ viewport: { width: 1440, height: 1600 } });

  test('a refresh glides with no blank frame', async ({ page, browserName }) => {
    test.setTimeout(60_000);
    await open(page, URL);
    const [all = []] = await refreshOnce(page);
    expect(all.length).toBeGreaterThan(30);
    steady(all, 'line');
    for (const s of all) {
      // The new points enter from the right: no empty strip opens at the plot's right edge.
      expect(s.edge, `right edge at ${String(s.view)}`).toBeGreaterThan(0);
    }
    // WebKit's headless software canvas draws few frames of a full board in the 350 ms glide
    // (as for `e2e:chart-morph`): at least one between the windows there, more on Chromium.
    glides(all, browserName === 'webkit' ? 1 : 3, 'line');
  });

  test('a stat counts and glides on a refresh', async ({ page, browserName }) => {
    test.setTimeout(60_000);
    await open(page, URL);
    for (const t of await colourTransition(page)) {
      expect(t).toContain('color');
      expect(t).toContain('0.35s');
    }
    const [, stat = []] = await refreshOnce(page, '1.5');
    expect(stat.length).toBeGreaterThan(30);
    steady(stat, 'stat');
    glides(stat, browserName === 'webkit' ? 1 : 3, 'stat');
    // The old number, the new one and some on the way. WebKit's headless software canvas draws
    // one or two frames of the board in the 350 ms tween, late on the ease-out curve, where the
    // number already reads as the new one: there only the old and the new are required.
    expect(numbers(stat), 'numbers drawn').toBeGreaterThanOrEqual(browserName === 'webkit' ? 2 : 4);
  });

  test('a fixed range eases on a refresh', async ({ page, browserName }) => {
    test.setTimeout(60_000);
    await open(page, FIXED);
    const line = lineFrame(page);
    const stat = statFrame(page);
    for (const f of [line, stat]) await expect(f).toHaveAttribute('data-frame-ready', 'true');
    await expect(line).toHaveAttribute('data-value-axis', /,auto$/);
    const before = Number(((await line.getAttribute('data-value-axis')) ?? '').split(',')[1]);
    await sample(line, 'line');
    await sample(stat, 'stat');
    await setScale(page, '20');
    // The next 10 s tick refreshes the fixed range: the answer rises past the thresholds (2 500,
    // which hold the auto axis before), most of it still inside the old axis.
    await expect
      .poll(
        async () => Number(((await line.getAttribute('data-value-axis')) ?? '').split(',')[1]),
        { timeout: 20_000 },
      )
      .toBeGreaterThan(before * 1.05);
    await page.waitForTimeout(500);
    await stop(page);
    const lines = await samples(page, 'line');
    const stats = await samples(page, 'stat');
    const after = axisMax(lines.at(-1));
    steady(lines, 'line');
    steady(stats, 'stat');
    // The window stays where it is.
    for (const s of [...lines, ...stats]) expect(s.view).toBe(OLD);
    // The value axis eases: maxima between the old and the new, in order.
    const maxes = lines.map(axisMax);
    const on = new Set(maxes.filter((m) => m > before && m < after));
    // WebKit: few frames in the tween (see above), none required between.
    expect(on.size, 'value axes between').toBeGreaterThanOrEqual(browserName === 'webkit' ? 0 : 3);
    for (let i = 1; i < maxes.length; i++) {
      expect(maxes[i] ?? NaN).toBeGreaterThanOrEqual(maxes[i - 1] ?? NaN);
    }
    expect(numbers(stats), 'numbers drawn').toBeGreaterThanOrEqual(
      browserName === 'webkit' ? 2 : 4,
    );
  });

  test('reduced motion cuts on a refresh', async ({ page }) => {
    test.setTimeout(60_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, URL);
    for (const t of await colourTransition(page)) expect(t).toMatch(/ 0s/);
    const [line = [], stat = []] = await refreshOnce(page, '1.5');
    for (const s of [...line, ...stat]) {
      const [f] = viewOf(s);
      expect([T - 5 * MIN, T + SHIFT - 5 * MIN]).toContain(f);
      expect(s.ink).toBeGreaterThan(20);
    }
    // The old number, then the new one.
    expect(numbers(stat)).toBeLessThanOrEqual(2);
  });
});
