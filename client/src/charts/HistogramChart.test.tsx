// unit:hist-panel (#208 Part 2; T21-014 to T21-016, T21 §10 H6, H8a, H14, H15, H23): the panel
// body over the worker (a fake worker env), the notices, the legend, the meter and its popover,
// the bin select reading its series, Enter on an empty bin, and the value brush.
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../data/frames';
import type { HistogramSpec } from '../engine/api';
import { InspectorHost } from '../inspector/host';
import { lastFrame, renderChart } from '../test/chartFrameKit';
import { fakeEngine } from '../test/fakeEngine';
import { fakeHistogramKit } from '../test/fakeHistogramWorker';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { count, opt, Q, series } from '../test/histKit';
import { setHistogramEnv } from '../vis/transforms/histogramClient';
import type { HistogramOptions } from '../vis/transforms/histogram';
import { HistogramChart } from './HistogramChart';

const NONE = { kind: 'none' } as const;
const ORIGIN = {
  surface: 'board' as const,
  panelId: 'p1',
  title: 'Latency',
  query: { lang: 'promql' as const, text: 'x' },
  unit: NONE,
};

beforeEach(() => {
  installResizeObserver();
  setHistogramEnv(fakeHistogramKit().env);
});

afterEach(() => {
  cleanup();
  setHistogramEnv(null);
});

function specOf(o: HistogramOptions): HistogramSpec {
  return {
    kind: 'histogram',
    title: 'Latency',
    unit: NONE,
    scale: o.scale,
    groupMode: o.groupMode,
    cumulative: o.cumulative,
  };
}

function mount(input: readonly SeriesFrame[], o: HistogramOptions) {
  const engine = fakeEngine();
  renderChart(
    engine,
    <InspectorHost
      surface="board"
      filters={[]}
      originKey={(id) => id}
      onEditQuery={() => undefined}
    >
      <div data-panel-id="p1">
        <HistogramChart
          panelId="p1"
          spec={specOf(o)}
          options={o}
          series={input}
          source="range"
          query={Q}
          origin={ORIGIN}
        />
      </div>
    </InspectorHost>,
  );
  return engine;
}

const g = (v: string, values: readonly number[]): SeriesFrame => series({ g: v }, values);

describe('unit:hist-panel', () => {
  it('H6: none shown: the plot text, the legend and the per-group popover', async () => {
    mount([g('A', [0, 0]), g('B', [0, Infinity])], opt({ scale: 'log', groupBy: 'g' }));
    expect(
      await screen.findByText(
        'No values shown: 3 ≤ 0 not shown (log) · 1 infinite values not shown',
      ),
    ).toBeTruthy();
    expect(screen.getByText('A (no values shown)')).toBeTruthy();
    expect(screen.getByText('B (no values shown)')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /3 ≤ 0 not shown \(log\)/ }));
    const lines = await screen.findAllByRole('listitem');
    expect(lines.map((l) => l.textContent)).toContain('A: 2 ≤ 0');
    expect(lines.map((l) => l.textContent)).toContain('B: 1 ≤ 0, 1 infinite');
  });

  it('H8a: nothing received reads "No data", and no meter: nothing is missing', async () => {
    mount([], opt());
    expect(await screen.findByText('No data')).toBeTruthy();
    // The focus target the table view returns to (T22-013), and no live region (#888).
    const notice = document.querySelector('[data-hist-notice]');
    expect(notice).toHaveAttribute('tabindex', '0');
    expect(notice).toHaveAttribute('role', 'group');
    expect(document.querySelector('[data-hist-meter]')).toBeNull();
  });

  it('H14: a bin selects its series and opens the Inspector; Enter on an empty bin announces', async () => {
    const A = series({ s: 'A' }, [1, 2, 2]);
    const B = series({ s: 'B' }, [3, 4, 10]);
    const engine = mount([A, B], count(9));
    await waitFor(() => {
      expect(engine.frames.length).toBeGreaterThan(0);
    });
    const f = lastFrame(engine);
    act(() => {
      f.emit('select', {
        source: 'pointer',
        item: {
          kind: 'bin',
          index: 0,
          group: 0,
          from: 1,
          to: 2,
          count: 1,
          share: 1 / 6,
          groupShare: 1 / 6,
          cumulative: null,
        },
      });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-inspector-value]')?.textContent).toBe('1');
    });
    act(() => {
      f.emit('select', {
        source: 'keyboard',
        item: {
          kind: 'bin',
          index: 5,
          group: 0,
          from: 6,
          to: 7,
          count: 0,
          share: 0,
          groupShare: 0,
          cumulative: null,
        },
      });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-hist-live]')?.textContent).toBe('empty bin');
    });
  });

  it('H15: a value brush sets the band on the spec', async () => {
    const engine = mount([series({ s: 'A' }, [1, 2, 2]), series({ s: 'B' }, [3, 4, 10])], count(3));
    await waitFor(() => {
      expect(engine.frames.length).toBeGreaterThan(0);
    });
    const f = lastFrame(engine);
    act(() => {
      f.emit('select', {
        source: 'pointer',
        item: { kind: 'xRange', first: 1, last: 2, from: 4, to: 10 },
      });
    });
    await waitFor(() => {
      const specs = f.calls.filter((c) => c.method === 'setSpec').map((c) => c.args[0]);
      expect(specs.at(-1)).toMatchObject({ kind: 'histogram', xRange: { from: 4, to: 10 } });
    });
  });
});
