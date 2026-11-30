// unit:state-names: a state timeline names its rows as the line legend names its series (#204): by
// the panel's legend name template, a series' own name (a per-ref template) first; the full label
// set only without either.
import { cleanup } from '@testing-library/react';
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
