/**
 * Colour by in the 3D workspace (#485; T30 §4.3, T30-004, T30-007): the workspace toolbar's Colour
 * control beside the Look toggle (Series, Value, Thresholds; no Auto) starts at the resolved 3D
 * source and sets the workspace frame's `colourBy.d3` with a new spec only (no new frame, no data);
 * it is session view state, never the panel's. The workspace shows the colour bar of the 3D source
 * at the end of the morph, and the panel frame keeps its 2D source.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { Providers } from '../app/providers';
import type { FrameData, FrameSummary, VisSpec } from '../engine/api';
import { ChartEngineContext } from '../engine/index';
import { createClock } from '../state/clock';
import { fakeEngine, type FakeEngine, type FakeFrame } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { T } from '../test/renderApp';
import { ChartFrame } from './ChartFrame';

const FROM = Date.UTC(2026, 10, 19, 12);
const TO = Date.UTC(2026, 10, 19, 13);
const URL0 = `/t/demo/x?from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=off`;
const LINE: VisSpec = {
  kind: 'line',
  title: 'CPU',
  unit: { kind: 'percentunit' },
  thresholds: [{ value: 0.8, state: 'watch', label: '≥ 80 %' }],
  colourBy: { d2: 'series', d3: 'thresholds', axis: 'left' },
};
const DATA: FrameData = {
  kind: 'series',
  series: [
    {
      key: '00000000000000a1',
      labels: {},
      timestamps: new Float64Array([FROM]),
      values: new Float64Array([0.5]),
    },
  ],
};
const SUMMARY: FrameSummary = {
  kind: 'line',
  seriesTotal: 1,
  seriesShown: 1,
  fromMs: FROM,
  toMs: TO,
  min: 0.5,
  max: 0.5,
  last: 0.5,
  plot: { x: 50, y: 8, width: 900, height: 200 },
  valueAxis: { min: 0, max: 1, manual: false },
  thresholdLabels: [],
  eventLabels: [],
  geo: null,
};

function mount(engine: FakeEngine, spec: VisSpec = LINE) {
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <ChartEngineContext.Provider value={engine}>
            <ChartFrame spec={spec} data={DATA} />
          </ChartEngineContext.Provider>
        ),
      },
    ],
    { initialEntries: [URL0] },
  );
  return render(
    <Providers
      deps={{
        api: new StubApi(),
        queryClient: new QueryClient(),
        clock: createClock(() => T),
        timeZone: 'Europe/London',
      }}
    >
      <RouterProvider router={router} />
    </Providers>,
  );
}

function ready(f: FakeFrame): void {
  act(() => {
    f.emit('a11y', SUMMARY);
    f.emit('view3d', { available: true, view: '2d', p: 0 });
  });
}

const specs = (f: FakeFrame): VisSpec[] =>
  f.calls.filter((c) => c.method === 'setSpec').map((c) => c.args[0] as VisSpec);

describe('unit:colour-by-3d (workspace)', () => {
  beforeEach(() => {
    installResizeObserver();
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: false,
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('the Colour control starts at the 3D source and sets d3 by a new spec only', async () => {
    const engine = fakeEngine();
    mount(engine);
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    await userEvent.click(screen.getByRole('button', { name: '3D view' }));
    await screen.findByRole('dialog');
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    ready(ws);
    const group = screen.getByRole('radiogroup', { name: 'Colour' });
    expect(group).toBeTruthy();
    const thresholds = screen.getByRole('radio', { name: 'Thresholds' });
    expect(thresholds.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByRole('radio', { name: 'Auto' })).toBeNull();
    const before = engine.frames.length;
    const dataCalls = ws.calls.filter((c) => c.method === 'setData').length;
    await userEvent.click(screen.getByRole('radio', { name: 'Value' }));
    await waitFor(() => {
      const last = specs(ws).at(-1);
      expect(last?.kind === 'line' ? last.colourBy?.d3 : null).toBe('value');
    });
    expect(engine.frames.length).toBe(before);
    expect(ws.calls.filter((c) => c.method === 'setData').length).toBe(dataCalls);
    // The panel keeps its own sources.
    const p = specs(panel).at(-1);
    expect(p?.kind === 'line' ? p.colourBy : null).toEqual(LINE.colourBy);
  });

  it('the workspace shows the 3D source colour bar at the end of the morph', async () => {
    const engine = fakeEngine();
    // Another panel (the Colour control's choice is remembered per panel this session).
    mount(engine, { ...LINE, title: 'CPU, other' });
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    // The panel's 2D view is in series colours: no bar.
    expect(document.querySelector('[data-colour-bar]')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '3D view' }));
    await screen.findByRole('dialog');
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    ready(ws);
    act(() => {
      ws.emit('view3d', { available: true, view: '3d', p: 1, style: 'waterfall' });
    });
    await waitFor(
      () => {
        const bar = document.querySelector('[data-workspace-3d] [data-colour-bar]');
        expect(bar?.getAttribute('data-colour-bar')).toBe('thresholds');
      },
      { timeout: 4000 },
    );
  }, 15_000);
});
