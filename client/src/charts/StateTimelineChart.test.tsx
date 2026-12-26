// unit:state-names: a state timeline names its rows as the line legend names its series (#204): by
// the panel's legend name template, a series' own name (a per-ref template) first; the full label
// set only without either.
import { act, cleanup, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FrameData, SeriesFrame } from '../data/frames';
import type { StateTimelineSpec } from '../engine/api';
import { lastFrame, renderChart } from '../test/chartFrameKit';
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
