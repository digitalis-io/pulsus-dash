/**
 * The backtest chart (#673 §4.1a, §4.2, §4.2a; ALR-095, r1 #1, #6, r2 #1): the figures and lanes
 * of another value only ever show as updating; the lane's text table; the panel's kind and style
 * kept for line and bars, any other kind drawn as a line captioned "Backtest shown over time"; the
 * Fired row of an edited rule.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlertOverlaySpan, DataPanelSpec } from '../../api/types';
import { burnData, windowOf } from '../../alerts/core/burn';
import { figures as figuresOf, type Figures, type FiguresContext } from '../../alerts/core/figures';
import { fromSpec } from '../../alerts/core/rule';
import { prepare, simulate } from '../../alerts/core/simulate';
import type { CoreRule } from '../../alerts/core/types';
import { createSimEngine, type SimEngine } from '../../alerts/sim/pool';
import { ruleKey, type SimResult, type SimRule } from '../../alerts/sim/types';
import type { SeriesFrame } from '../../data/frames';
import { liveData, liveSpec } from '../../test/liveBurn';
import type { VisSpec } from '../../engine/api';
import { lastFrame, renderChart } from '../../test/chartFrameKit';
import { coreRule } from '../../test/backtestSynth';
import { FakeSim, summaryOf } from '../../test/backtestKit';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { fakeEngine, type FakeEngine } from '../../test/fakeEngine';
import { BacktestChart, type BacktestChartProps, type BacktestEdit } from './BacktestChart';
import { BacktestFigures } from './BacktestFigures';
import styles from './Backtest.module.css';
import { motion, opacity } from '../../styles/tokens';
import { LiveSim } from './backtestLive';
import { LATE } from '../../test/late';

afterEach(cleanup);

/**
 * The backtest's style sheet in the document, its class names as the module hashes them and its
 * tokens as their values (jsdom resolves neither): what the computed opacity of a lane reads.
 */
const motionFast = `${String(motion.fast)}ms`;

function injectBacktestCss(): void {
  let css = readFileSync(join(process.cwd(), 'src/pages/board/Backtest.module.css'), 'utf8');
  // The module object is a proxy (no keys to list): map each class selector through it.
  css = css.replace(
    /\.([A-Za-z][A-Za-z0-9]*)(?![\w-])/g,
    (_m, n: string) => `.${String(styles[n])}`,
  );
  css = css
    .replace(/var\(--opacity-updating\)/g, String(opacity.updating))
    .replace(/var\(--motion-fast\)/g, motionFast);
  const el = document.createElement('style');
  el.textContent = css;
  document.head.append(el);
}

const T0 = Date.UTC(2026, 0, 1);
const at = (h: number, m: number): number => T0 + (h * 60 + m) * 60_000;
const FROM = T0;
const TO = T0 + 86_400_000;

const SERIES = [
  {
    key: '00000000000000a1',
    labels: { pod: 'a' },
    timestamps: Float64Array.of(FROM, FROM + 60_000, FROM + 120_000),
    values: Float64Array.of(1, 2, 3),
  },
];

const panel = (vis: DataPanelSpec['vis']): DataPanelSpec => ({
  id: 'p-1',
  title: 'Latency',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  queries: [{ ref: 'A', lang: 'promql', text: 'latency' }],
  vis,
});

const above = (value: number): CoreRule =>
  coreRule({
    forMs: 300_000,
    cond: {
      type: 'threshold',
      op: 'above',
      value,
      low: 0,
      high: 0,
      by: 0,
      percent: false,
      overMs: 0,
    },
  });

function edit(value: number, onCommit = vi.fn()): BacktestEdit {
  return {
    id: 'draft',
    rule: above(value),
    label: 'Would fire',
    handleLabel: 'Alert threshold',
    health: 'degraded',
    bounds: [{ key: 'value', value }],
    chip: (_k, v) => `⚠ SEV2 > ${String(v)} s · 5m`,
    onCommit,
  };
}

function figuresWith(spans: readonly [number, number][]): Figures {
  return {
    fired: spans.length,
    markers: spans.map(([from]) => ({ series: 0, t: from })),
    spans: spans.map(([from, to]) => ({ series: 0, from, to })),
    matched: null,
    incidents: null,
    unmatchedFirings: spans.length,
    medianLeadMs: null,
    pagesPerMonth: 0,
  };
}

function resultFor(seq: number, value: number, spans: readonly [number, number][] = []) {
  return {
    seq,
    keys: new Map([['draft', ruleKey(above(value))]]),
    figures: new Map([['draft', figuresWith(spans)]]),
    ms: 1,
  };
}

async function frame(): Promise<void> {
  await act(async () => {
    await new Promise((r) =>
      requestAnimationFrame(() => {
        r(null);
      }),
    );
  });
}

async function mount(
  o: {
    vis?: DataPanelSpec['vis'];
    resolved?: 'line' | 'bars' | null;
    value?: number;
    fired?: readonly AlertOverlaySpan[] | 'failed';
    sim?: FakeSim;
  } = {},
) {
  const engine: FakeEngine = fakeEngine();
  const sim = o.sim ?? new FakeSim(SERIES);
  const live = new LiveSim(sim);
  const e = edit(o.value ?? 1.5);
  live.commit([{ id: e.id, rule: e.rule }]);
  renderChart(
    engine,
    <>
      <BacktestChart
        panel={panel(o.vis ?? { kind: 'line', unit: { id: 'seconds' } })}
        resolved={o.resolved ?? null}
        live={live}
        edits={[e]}
        {...(o.fired === undefined ? {} : { fired: o.fired })}
        window={{ fromMs: FROM, toMs: TO }}
        span="1d"
        onSpan={() => undefined}
        tooMany={[]}
        notice={null}
        truncated={false}
        averaged={null}
      />
      <BacktestFigures live={live} id="draft" health="degraded" contextLoading={false} />
    </>,
  );
  await waitFor(() => {
    expect(engine.frames.length).toBeGreaterThan(0);
  });
  act(() => {
    lastFrame(engine).emit('a11y', summaryOf(0, 10, FROM, TO));
  });
  return { engine, sim, live, e };
}

const specOf = (engine: FakeEngine): VisSpec => lastFrame(engine).last('setSpec')?.[0] as VisSpec;

const lane = () => document.querySelector<HTMLElement>('[data-backtest-lanes]');

describe('the notice of a backtest that reads or failed (#814)', () => {
  const show = (o: Partial<BacktestChartProps>) =>
    render(
      <BacktestChart
        panel={panel({ kind: 'line' })}
        resolved={null}
        live={null}
        edits={[]}
        window={{ fromMs: FROM, toMs: TO }}
        span="7d"
        onSpan={() => undefined}
        tooMany={[]}
        notice="Running the backtest…"
        truncated={false}
        averaged={null}
        {...o}
      />,
    );

  it('counts the requests beside the notice, outside the live region', () => {
    let counts = { done: 11, total: 29 };
    const subs = new Set<() => void>();
    show({
      progress: {
        counts: () => counts,
        subscribe: (cb) => {
          subs.add(cb);
          return () => subs.delete(cb);
        },
      },
    });
    expect(screen.getByText('11 of 29')).toBeVisible();
    act(() => {
      counts = { done: 12, total: 29 };
      for (const cb of subs) cb();
    });
    expect(screen.getByText('12 of 29')).toBeVisible();
    // The live region holds the notice alone.
    expect(screen.getByText('Running the backtest…')).toHaveAttribute('role', 'status');
    expect(screen.getByText('12 of 29').closest('[role="status"]')).toBeNull();
  });

  it('a failed backtest has Retry', async () => {
    const onRetry = vi.fn();
    show({ notice: 'The backtest could not run', onRetry });
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe('BacktestChart (#673 §4.2)', () => {
  beforeEach(() => {
    installResizeObserver();
  });
  it('freshness', async () => {
    const { sim } = await mount({ value: 1.5 });
    act(() => {
      sim.publish(resultFor(1, 1.5));
    });
    await frame();
    expect(lane()?.dataset['fresh']).toBe('current');
    const slider = screen.getByRole('slider', { name: 'Alert threshold' });
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    // The dim applies the moment the shown key stops matching the handle (r1 #2).
    expect(lane()?.dataset['fresh']).toBe('updating');
    expect(lane()?.className).toMatch(/updating/);
    const figures = document.querySelector<HTMLElement>('[data-backtest-figures]');
    expect(figures?.dataset['fresh']).toBe('updating');
    expect(figures?.className).toMatch(/updating/);
    fireEvent.keyDown(slider, { key: 'ArrowUp' });
    expect(sim.runs.at(-1)?.[0]?.rule.cond.value).toBe(1.7);
    expect(lane()?.dataset['fresh']).toBe('updating');
    act(() => {
      sim.publish(resultFor(2, 1.6, [[at(1, 0), at(1, 10)]]));
    });
    await frame();
    expect(lane()?.dataset['fresh']).toBe('updating');
    expect(lane()?.getAttribute('aria-busy')).toBe('true');
    act(() => {
      sim.publish(resultFor(3, 1.7));
    });
    await frame();
    expect(lane()?.dataset['fresh']).toBe('current');
    expect(lane()?.getAttribute('aria-busy')).toBe('false');
    expect(lane()?.className).not.toMatch(/updating/);
    expect(document.querySelector('[data-backtest-figures]')?.className).not.toMatch(/updating/);
    const status = document.querySelector('[data-backtest-announce]');
    expect(status?.textContent ?? '').toBe('');
    // Said once the handle rests; seconds later it is no longer about the last move.
    await waitFor(() => {
      expect(status?.textContent).toBe('Would have fired · 0');
    }, LATE);
  });

  it('updating dims at once, fades back in (r2 #2)', async () => {
    injectBacktestCss();
    const { sim } = await mount({ value: 1.5 });
    act(() => {
      sim.publish(resultFor(1, 1.5));
    });
    await frame();
    const figures = () => document.querySelector<HTMLElement>('[data-backtest-figures]');
    const shown = (el: HTMLElement | null) => (el === null ? null : getComputedStyle(el));
    expect(shown(lane())?.opacity ?? '1').not.toBe(String(opacity.updating));
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Alert threshold' }), { key: 'ArrowUp' });
    // The instant the key stops matching: the updating opacity, with no transition into it.
    for (const el of [lane(), figures()]) {
      expect(shown(el)?.opacity).toBe(String(opacity.updating));
      expect(shown(el)?.getPropertyValue('transition')).toBe('none');
    }
    act(() => {
      sim.publish(resultFor(2, 1.6));
    });
    await frame();
    // Current again: full opacity, fading back in over motion-fast.
    for (const el of [lane(), figures()]) {
      expect(shown(el)?.opacity ?? '1').not.toBe(String(opacity.updating));
      expect(shown(el)?.getPropertyValue('transition')).toMatch(/opacity (0\.15s|150ms)/);
    }
  });

  it('lane text', async () => {
    const would: [number, number][] = [[at(10, 5), at(10, 25)]];
    for (let k = 1; k <= 61; k++)
      would.push([at(11, 0) + k * 600_000, at(11, 0) + k * 600_000 + 60_000]);
    const fired: AlertOverlaySpan[] = [
      { from: at(10, 0), to: at(10, 20), clipped: false, state: 'firing' },
    ];
    const { sim } = await mount({ fired });
    act(() => {
      sim.publish(resultFor(1, 1.5, would));
    });
    await frame();
    const table = screen.getByRole('table', { name: 'Alert lane' });
    const rows = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) =>
        within(r)
          .queryAllByRole('cell')
          .map((c) => c.textContent),
      );
    expect(rows[0]).toEqual(['Fired', '10:00', '10:20']);
    expect(rows[1]).toEqual(['Would fire', '10:05', '10:25']);
    expect(rows.filter((r) => r[0] === 'Would fire')).toHaveLength(50);
    expect(within(table).getByText('and 12 more')).toBeTruthy();
  });

  it('kind: styled line', async () => {
    const options = { fillOpacity: 40, stack: 'normal', drawStyle: 'points' } as const;
    const line = await mount({ vis: { kind: 'line', unit: { id: 'seconds' }, options } });
    await waitFor(() => {
      expect(specOf(line.engine).kind).toBe('line');
    });
    const spec = specOf(line.engine);
    if (spec.kind !== 'line') throw new Error('not a line');
    expect(spec.style?.fill).toEqual({ opacity: 40, gradient: 'none' });
    expect(spec.style?.stack?.mode).toBe('normal');
    expect(spec.style?.draw).toBe('points');
    expect(screen.queryByText('Backtest shown over time')).toBeNull();
    expect(screen.getByRole('slider', { name: 'Alert threshold' })).toBeTruthy();
    // The backtest's window, not the page's (the URL's 12:00–13:00 on 2026-11-19).
    expect(lastFrame(line.engine).last('setTimeWindow')?.[0]).toEqual({ fromMs: FROM, toMs: TO });
    cleanup();

    const bars = await mount({ vis: { kind: 'auto' }, resolved: 'bars' });
    await waitFor(() => {
      expect(specOf(bars.engine).kind).toBe('bars');
    });
    expect(screen.getByRole('slider', { name: 'Alert threshold' })).toBeTruthy();
    expect(screen.queryByText('Backtest shown over time')).toBeNull();
  });

  it('kind: stat', async () => {
    const unit = { id: 'seconds' } as const;
    const asLine = await mount({ vis: { kind: 'line', unit } });
    await waitFor(() => {
      expect(specOf(asLine.engine).kind).toBe('line');
    });
    const want = specOf(asLine.engine);
    cleanup();
    const stat = await mount({ vis: { kind: 'stat', unit } });
    await waitFor(() => {
      expect(specOf(stat.engine).kind).toBe('line');
    });
    const spec = specOf(stat.engine);
    expect(spec.unit).toEqual(want.unit);
    if (spec.kind !== 'line' || want.kind !== 'line') throw new Error('not a line');
    expect(spec.seriesStyle).toEqual(want.seriesStyle);
    expect(spec.colourBy).toEqual(want.colourBy);
    expect(screen.getByText('Backtest shown over time')).toBeTruthy();
    expect(screen.getByRole('slider', { name: 'Alert threshold' })).toBeTruthy();
    expect(lane()).not.toBeNull();
  });

  it('fired row', async () => {
    const fired: AlertOverlaySpan[] = [
      { from: at(10, 0), to: at(10, 20), clipped: false, state: 'firing' },
    ];
    await mount({ fired });
    await frame();
    expect(document.querySelectorAll('[data-lane="fired"] [data-fired-span]')).toHaveLength(1);
    cleanup();
    await mount({});
    expect(document.querySelector('[data-lane="fired"]')).toBeNull();
    cleanup();
    await mount({ fired: 'failed' });
    expect(screen.getByText('The rule’s firing history could not be read')).toBeTruthy();
  });

  it('window freshness (#684 §4.4, issue AC 2)', async () => {
    const d = liveData();
    const w = windowOf(d);
    const spec = liveSpec();
    const withFactor = (factor: number): CoreRule => {
      const c = spec.condition;
      const [first, ...rest] = c.windows ?? [];
      if (first === undefined) throw new Error('no window');
      return fromSpec({ ...spec, condition: { ...c, windows: [{ ...first, factor }, ...rest] } });
    };
    const want = (r: CoreRule): Figures =>
      figuresOf(simulate(prepare(burnData(d, r.cond)), r), w, NO_CONTEXT);
    const sim = new HeldSim(createSimEngine(d, { limit: Number.MAX_SAFE_INTEGER }));
    const live = new LiveSim(sim);
    const first = withFactor(14.4);
    const e: BacktestEdit = {
      id: 'draft',
      rule: first,
      label: 'Would fire',
      handleLabel: 'Alert threshold',
      health: 'failing',
      bounds: [],
      chip: () => '⚠ SEV1 burn',
      onCommit: vi.fn(),
    };
    live.commit([{ id: e.id, rule: first }]);
    const engine: FakeEngine = fakeEngine();
    renderChart(
      engine,
      <>
        <BacktestChart
          panel={panel({ kind: 'line', unit: { id: 'percentunit' } })}
          resolved={null}
          live={live}
          edits={[e]}
          window={{ fromMs: w.startMs, toMs: w.startMs + (w.n - 1) * w.stepMs }}
          span="1d"
          onSpan={() => undefined}
          tooMany={[]}
          notice={null}
          truncated={false}
          averaged={null}
        />
        <BacktestFigures live={live} id="draft" health="failing" contextLoading={false} />
      </>,
    );
    await waitFor(() => {
      expect(engine.frames.length).toBeGreaterThan(0);
    });
    act(() => {
      lastFrame(engine).emit('a11y', summaryOf(0, 0.1, w.startMs, w.startMs + w.n * w.stepMs));
    });
    act(() => {
      sim.release();
    });
    await frame();
    expect(lane()?.dataset['fresh']).toBe('current');
    expect(live.snapshot().result?.figures.get('draft')).toEqual(want(first));
    // The chart's series are the window's ratios: none of the lead.
    expect((await sim.frame())[0]?.timestamps[0]).toBe(w.startMs);

    // Factor 14.4 → 10: the same data, re-run; another value's figures show as updating.
    const second = withFactor(10);
    act(() => {
      live.commit([{ id: 'draft', rule: second }]);
    });
    expect(lane()?.dataset['fresh']).toBe('updating');
    expect(lane()?.getAttribute('aria-busy')).toBe('true');
    expect(document.querySelector<HTMLElement>('[data-backtest-figures]')?.dataset['fresh']).toBe(
      'updating',
    );
    act(() => {
      sim.release();
    });
    await frame();
    expect(lane()?.dataset['fresh']).toBe('current');
    expect(lane()?.getAttribute('aria-busy')).toBe('false');
    expect(live.snapshot().result?.figures.get('draft')).toEqual(want(second));
    // A burn condition has no line and no handle (07).
    expect(screen.queryByRole('slider', { name: 'Alert threshold' })).toBeNull();
    expect(document.querySelector('[data-alert-line]')).toBeNull();
  });
});

const NO_CONTEXT: FiguresContext = {
  history: { available: false },
  routing: null,
  ruleLabels: {},
  notify: false,
};

/** A real engine whose results reach the page only on `release` (a held delivery). */
class HeldSim implements SimEngine {
  private shown: SimResult | null = null;
  private readonly subs = new Set<() => void>();
  constructor(private readonly inner: SimEngine) {}
  get status(): SimEngine['status'] {
    return this.inner.status;
  }
  run(rules: readonly SimRule[]): void {
    this.inner.run(rules);
  }
  setContext(ctx: FiguresContext): void {
    this.inner.setContext(ctx);
  }
  frame(): Promise<readonly SeriesFrame[]> {
    return this.inner.frame();
  }
  subscribe(cb: () => void): () => void {
    this.subs.add(cb);
    return () => {
      this.subs.delete(cb);
    };
  }
  latest(): SimResult | null {
    return this.shown;
  }
  dispose(): void {
    this.inner.dispose();
  }
  /** Delivers the engine's latest result. */
  release(): void {
    this.shown = this.inner.latest();
    for (const cb of [...this.subs]) cb();
  }
}
