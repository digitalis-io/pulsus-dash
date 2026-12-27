// unit:state-names: a state timeline names its rows as the line legend names its series (#204): by
// the panel's legend name template, a series' own name (a per-ref template) first; the full label
// set only without either.
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FrameData, SeriesFrame } from '../data/frames';
import type { FrameSummary, StateTimelineSpec } from '../engine/api';
import { Canvas2DEngine } from '../engine/canvas2d/Canvas2DEngine';
import { lastFrame, renderChart } from '../test/chartFrameKit';
import { harness } from '../test/engineHarness';
import { fakeEngine, type FakeEngine } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { EMPTY_COMPLETENESS } from '../test/histogramFixtures';
import { series } from '../test/histKit';
import { StateTimelineChart } from './StateTimelineChart';

const SPEC: StateTimelineSpec = {
  kind: 'stateTimeline',
  title: 'Targets up',
  unit: { kind: 'none' },
  mappings: [],
  showValues: 'auto',
  rowHeight: 0.9,
  perPage: 20,
};

beforeEach(() => {
  installResizeObserver();
});

afterEach(() => {
  cleanup();
});

function mount(s: readonly SeriesFrame[], legendFormat: string | null): FakeEngine {
  const engine = fakeEngine();
  const data: FrameData = { kind: 'series', series: s };
  renderChart(
    engine,
    <StateTimelineChart
      spec={SPEC}
      data={data}
      completeness={EMPTY_COMPLETENESS}
      query="up"
      legendFormat={legendFormat}
    />,
  );
  return engine;
}

/** The row names the engine was given: each series' `name`, or null for the engine's own. */
function drawnNames(engine: FakeEngine): (string | null)[] {
  const d = lastFrame(engine).last('setData')?.[0] as FrameData | undefined;
  if (d?.kind !== 'series') throw new Error('no series data');
  return d.series.map((x) => x.name ?? null);
}

describe('unit:state-names', () => {
  it('rows take the panel legend name template', () => {
    const engine = mount(
      [series({ job: 'apiserver', instance: 'a:1' }, [1, 1]), series({ job: 'kubelet' }, [0, 1])],
      '{{job}}',
    );
    expect(drawnNames(engine)).toEqual(['apiserver', 'kubelet']);
  });

  it("a series' own name (a per-ref template) wins over the panel template", () => {
    const own = { ...series({ job: 'apiserver' }, [1, 1]), name: 'api · A' };
    const engine = mount([own, series({ job: 'kubelet' }, [1, 1])], '{{job}}');
    expect(drawnNames(engine)).toEqual(['api · A', 'kubelet']);
  });

  it('without a template the engine names rows by their labels', () => {
    const engine = mount([series({ job: 'apiserver' }, [1, 1])], null);
    expect(drawnNames(engine)).toEqual([null]);
  });
});

it('short problems drawn wider are said first, and the whole line is in its title (#857)', async () => {
  const engine = mount([series({ job: 'a' }, [1, 1])], null);
  act(() => {
    lastFrame(engine).emit('a11y', {
      kind: 'stateTimeline',
      geo: null,
      seriesTotal: 1,
      seriesShown: 1,
      fromMs: 0,
      toMs: 1,
      min: null,
      max: null,
      last: null,
      plot: { x: 0, y: 0, width: 100, height: 20 },
      valueAxis: null,
      thresholdLabels: [],
      eventLabels: [],
      states: { total: 1, capped: 1, page: 0, pages: 1, rows: 1, reduced: 2, reducedParts: 5, widened: true, vanished: 0, pageWorst: [null] }, // prettier-ignore
    });
  });
  const line = document.querySelector('[data-state-meter]');
  expect(line?.textContent).toMatch(/^Short problems are drawn wider than they lasted · 2 reduced/);
  expect(line).toHaveAttribute('title', line?.textContent ?? '');
  // On a phone the line can still be cut: the info button says it too.
  await userEvent.setup().tab();
  while (document.activeElement?.getAttribute('aria-label') !== 'About these values')
    await userEvent.tab();
  expect((await screen.findByRole('tooltip')).textContent).toContain(
    'drawn wider than they lasted',
  );
});

// Code review of #856, finding 2: the meter line takes height from the rows, so it can push the row it is about to
// the next page. Here the renderer draws at the height that the line leaves.
describe('the meter line and the rows of a page', () => {
  const MIN = 60_000;
  const W = { fromMs: 0, toMs: 60 * MIN };
  const OK_FAILING: StateTimelineSpec['mappings'] = [
    { match: { kind: 'value', value: 0 }, text: 'ok', colour: { role: 'state', state: 'ok' } },
    {
      match: { kind: 'value', value: 1 },
      text: 'bad',
      colour: { role: 'state', state: 'failing' },
    },
  ];
  /** `n` rows; only the last one has a run too short to be drawn alone. */
  const rowsOf = (n: number, short: boolean): SeriesFrame[] =>
    Array.from({ length: n }, (_, k) => {
      const at = Float64Array.from({ length: 721 }, (_x, i) => i * 5_000);
      const values = at.map((_x, i) => (short && k === n - 1 && i === 300 ? 1 : 0));
      return { ...series({ job: `j${String(k)}` }, []), timestamps: at, values };
    });
  const meterRoom = (): number => {
    const el = document.querySelector<HTMLElement>('[data-state-meter-line]');
    if (el === null || el.style.display === 'none') return 0;
    return Math.max(28, parseFloat(el.style.minHeight) || 0);
  };
  function show(n: number, height: number, laneRows: number) {
    const spec: StateTimelineSpec = {
      ...SPEC,
      mappings: OK_FAILING,
      ...(laneRows === 0 ? {} : { alerts: { tint: [], areas: [], laneRows, problem: [] } }),
    };
    const drawAt = (cssH: number, short: boolean): FrameSummary => {
      const h = harness(Canvas2DEngine);
      h.frame.setSpec(spec);
      h.frame.setData({ kind: 'series', stepMs: 5_000, series: rowsOf(n, short) });
      h.frame.setTimeWindow(W);
      h.frame.resize(400, cssH, 1);
      h.flush();
      return h.a11y.at(-1) as FrameSummary;
    };
    const engine = fakeEngine();
    renderChart(
      engine,
      <StateTimelineChart
        fill
        spec={spec}
        data={{ kind: 'series', stepMs: 5_000, series: rowsOf(n, true) }}
        completeness={EMPTY_COMPLETENESS}
        query="up"
      />,
    );
    /** The heights drawn until the line changes nothing; at most eight. */
    const settle = (short = true): number[] => {
      const seen: number[] = [];
      for (let i = 0; i < 8; i++) {
        const at = height - meterRoom();
        if (seen.at(-1) === at) return seen;
        seen.push(at);
        act(() => {
          lastFrame(engine).emit('a11y', drawAt(at, short));
        });
      }
      return seen;
    };
    return settle;
  }

  it.each([
    [2, 0],
    [4, 0],
    [4, 1],
    [4, 4],
    [5, 4],
  ])('%s rows, %s lanes: the layout settles at every height', (n, lanes) => {
    for (let height = 50; height < 260; height += 3) {
      const seen = show(n, height, lanes)();
      expect(seen.length, `${String(height)} px: ${seen.join(', ')}`).toBeLessThanOrEqual(2);
      cleanup();
    }
  });

  it('the room goes once the page has every row and none needs the line', () => {
    const settle = show(2, 240, 0);
    settle();
    expect(meterRoom()).toBe(28);
    expect(settle(false).length).toBeLessThanOrEqual(2);
    expect(meterRoom()).toBe(0);
  });
});
