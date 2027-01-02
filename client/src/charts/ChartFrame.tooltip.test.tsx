/**
 * unit:tooltip-options (#583, T27-016) through `ChartFrame` on a fake engine: `hidden` keeps the
 * crosshair's pill and value text but shows no card; a tooltip-only change never reaches the
 * renderer (the hover stays); the keyboard steps the rows in the tooltip's sort order.
 */
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import type {
  FrameData,
  FrameSummary,
  HoverRow,
  TimeHoverEvent,
  TooltipSpec,
  VisSpec,
} from '../engine/api';
import { renderChart, lastFrame } from '../test/chartFrameKit';
import { fakeEngine, type FakeFrame } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { ChartFrame } from './ChartFrame';

const FROM = Date.UTC(2026, 10, 19, 12);
const PLOT = { x: 50, y: 8, width: 900, height: 200 };
const DATA: FrameData = {
  kind: 'series',
  series: [
    { key: 'a', labels: {}, timestamps: new Float64Array([FROM]), values: new Float64Array([1]) },
  ],
};
const SUMMARY: FrameSummary = {
  kind: 'line',
  seriesTotal: 4,
  seriesShown: 4,
  fromMs: FROM,
  toMs: FROM + 3_600_000,
  min: 10,
  max: 30,
  last: 20,
  plot: PLOT,
  valueAxis: { min: 0, max: 40, manual: false },
  thresholdLabels: [],
  eventLabels: [],
  geo: null,
};

const row = (key: string, value: number): HoverRow => ({ key, name: key, colourIndex: 0, value });
/** Draw order a = 10, b = 30, c = 20, d = NaN. */
const R: HoverRow[] = [row('a', 10), row('b', 30), row('c', 20), row('d', NaN)];
const hoverOf = (source: TimeHoverEvent['source']): TimeHoverEvent => ({
  source,
  tMs: FROM + 600_000,
  xCss: 200,
  yCss: 60,
  rows: R,
});

const specOf = (tooltip: TooltipSpec): VisSpec => ({
  kind: 'line',
  title: 'T',
  unit: { kind: 'none' },
  tooltip,
});

/** The rendered frame's tooltip setter (set by `Frame` after it mounts). */
const control: { set: (t: TooltipSpec) => void } = { set: () => undefined };

function Frame({ initial }: { initial: TooltipSpec }) {
  const [tooltip, set] = useState(initial);
  useEffect(() => {
    control.set = set;
  }, []);
  return <ChartFrame spec={specOf(tooltip)} data={DATA} />;
}

async function ready(tooltip: TooltipSpec): Promise<FakeFrame> {
  const engine = fakeEngine();
  renderChart(engine, <Frame initial={tooltip} />);
  await waitFor(() => {
    expect(engine.frames).toHaveLength(1);
  });
  const f = lastFrame(engine);
  act(() => {
    f.emit('a11y', SUMMARY);
  });
  return f;
}

function tooltipEl(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-chart-tooltip]');
  if (el === null) throw new Error('no tooltip');
  return el;
}

beforeEach(() => {
  installResizeObserver();
});

describe('unit:tooltip-options ChartFrame', () => {
  it('hidden keeps crosshair, pill, value text', async () => {
    const f = await ready({ mode: 'hidden', sort: 'desc' });
    act(() => {
      f.emit('hover', hoverOf('pointer'));
    });
    const tip = tooltipEl();
    expect(tip).toHaveAttribute('hidden');
    expect(tip.querySelectorAll('[data-row]')).toHaveLength(0);
    expect(document.querySelector('[data-hover-time]')).not.toBeNull();
    const slider = screen.getByRole('slider', { name: 'Crosshair: T' });
    expect(slider.getAttribute('aria-valuetext')).toContain(': b 30');
  });

  it('a tooltip change does not resend the spec', async () => {
    const f = await ready({ mode: 'all', sort: 'desc' });
    const specs = (): number => f.calls.filter((c) => c.method === 'setSpec').length;
    const before = specs();
    // The renderer never sees the host-only member.
    expect(f.last('setSpec')?.[0]).not.toHaveProperty('tooltip');
    act(() => {
      f.emit('hover', hoverOf('pointer'));
    });
    act(() => {
      control.set({ mode: 'single', sort: 'desc' });
    });
    expect(specs()).toBe(before);
    expect(document.querySelector('[data-hover-time]')).not.toBeNull();
  });

  it('single asks the renderer for one dot, all for every row’s', async () => {
    const f = await ready({ mode: 'single', sort: 'desc' });
    expect(f.last('setOneDot')).toEqual([true]);
    act(() => {
      control.set({ mode: 'all', sort: 'desc' });
    });
    expect(f.last('setOneDot')).toEqual([false]);
  });

  it('ArrowDown steps rows in ascending order', async () => {
    const user = userEvent.setup();
    const f = await ready({ mode: 'single', sort: 'asc' });
    const slider = screen.getByRole('slider', { name: 'Crosshair: T' });
    act(() => {
      f.emit('hover', hoverOf('keyboard'));
    });
    slider.focus();
    await user.keyboard('{ArrowDown}');
    const text = slider.getAttribute('aria-valuetext') ?? '';
    expect(text).toContain(': c 20');
    expect(text).toContain('2 of 4');
    const rows = tooltipEl().querySelectorAll('[data-row] [data-name]');
    expect([...rows].map((e) => e.textContent)).toEqual(['c']);
  });
});

// #856: the marks and lanes under a plot of cells lie between it and the hovered time.
describe('ChartFrame over cells with alerts', () => {
  it.each([
    [18, 18],
    [0, 0],
    // Not yet drawn with its alerts.
    [undefined, 0],
  ])('a band of %s: the hovered time stands %s px lower', async (alertBand, lower) => {
    const none = { kind: 'none' } as const;
    const engine = fakeEngine();
    renderChart(
      engine,
      <ChartFrame
        spec={{
          kind: 'heatmap',
          title: 'T',
          unit: none,
          countUnit: none,
          alerts: { tint: [], areas: [], laneRows: 1, problem: [] },
        }}
        data={{
          kind: 'heatmap',
          heatmap: {
            timestamps: new Float64Array([FROM]),
            bounds: new Float64Array([1]),
            counts: new Float64Array([1]),
          },
        }}
      />,
    );
    await waitFor(() => {
      expect(engine.frames).toHaveLength(1);
    });
    const f = lastFrame(engine);
    act(() => {
      f.emit('a11y', {
        ...SUMMARY,
        kind: 'heatmap',
        valueAxis: null,
        ...(alertBand === undefined ? {} : { alertBand }),
      });
    });
    act(() => {
      f.emit('hover', hoverOf('pointer'));
    });
    const pill = document.querySelector<HTMLElement>('[data-hover-time]');
    expect(pill?.style.translate).toContain(`${String(PLOT.y + PLOT.height + lower + 2)}px`);
  });
});
