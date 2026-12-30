/**
 * unit:workspace-3d (owner decision 2026-11-30; T27 §4.3): a line panel's 3D button and `T` open
 * the 3D workspace, a modal whose chart is a second frame on the panel's own data (no query); it
 * morphs to 3D once drawn. Esc or Close morphs it back to 2D first, then the modal closes and
 * focus returns to the panel. The panel frame never leaves 2D. The look toggle switches the
 * waterfall and the perspective view.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { Providers } from '../app/providers';
import type { FrameData, FrameSummary, VisSpec } from '../engine/api';
import { ChartEngineContext } from '../engine/index';
import { createClock } from '../state/clock';
import { fakeEngine, type FakeEngine, type FakeFrame } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { T } from '../test/renderApp';
import { View3dTool } from '../panels/View3DButton';
import { ChartFrame, workspaceLoader } from './ChartFrame';
import { lanesText } from './chartText';
import { View3dSlotContext, useView3dSlot } from './view3dSlot';
import { LATE } from '../test/late';

const FROM = Date.UTC(2026, 10, 19, 12);
const TO = Date.UTC(2026, 10, 19, 13);
const URL0 = `/t/demo/x?from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=off`;
const LINE: VisSpec = { kind: 'line', title: 'Queries per second', unit: { kind: 'none' } };
const DATA: FrameData = {
  kind: 'series',
  series: [
    {
      key: '00000000000000a1',
      labels: {},
      timestamps: new Float64Array([FROM]),
      values: new Float64Array([1]),
    },
  ],
};

const SUMMARY: FrameSummary = {
  kind: 'line',
  seriesTotal: 1,
  seriesShown: 1,
  fromMs: FROM,
  toMs: TO,
  min: 1,
  max: 1,
  last: 1,
  plot: { x: 50, y: 8, width: 900, height: 200 },
  valueAxis: { min: 0, max: 1, manual: false },
  thresholdLabels: [],
  eventLabels: [],
  geo: null,
};

/** A host with an action row (a board panel's header tools, Explore's toolbar). */
function Host({ spec }: { spec: VisSpec }) {
  const [entry, slot] = useView3dSlot();
  return (
    <section data-host="">
      <div data-tools="">
        <View3dTool entry={entry} aria-label="View in 3D: Queries per second" />
      </div>
      <View3dSlotContext.Provider value={slot}>
        <ChartFrame spec={spec} data={DATA} />
      </View3dSlotContext.Provider>
    </section>
  );
}

/** A host that re-renders on every 3D state the chart reports (a board panel's header does). */
function Rerendering() {
  const [p, setP] = useState(0);
  return (
    <div data-host-p={p}>
      <ChartFrame
        spec={LINE}
        data={DATA}
        onView3d={(v) => {
          setP(v.p);
        }}
      />
    </div>
  );
}

function mount(
  engine: FakeEngine,
  api: StubApi,
  host?: VisSpec | 'rerendering',
  data: FrameData = DATA,
) {
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <ChartEngineContext.Provider value={engine}>
            {host === undefined ? (
              <ChartFrame spec={LINE} data={data} />
            ) : host === 'rerendering' ? (
              <Rerendering />
            ) : (
              <Host spec={host} />
            )}
          </ChartEngineContext.Provider>
        ),
      },
    ],
    { initialEntries: [URL0] },
  );
  return render(
    <Providers
      deps={{
        api,
        queryClient: new QueryClient(),
        clock: createClock(() => T),
        timeZone: 'Europe/London',
      }}
    >
      <RouterProvider router={router} />
    </Providers>,
  );
}

const views = (f: FakeFrame) => f.calls.filter((c) => c.method === 'setView').map((c) => c.args);

/** A frame on the GPU engine, drawn, in 2D. */
function ready(f: FakeFrame): void {
  act(() => {
    f.emit('a11y', SUMMARY);
    f.emit('view3d', { available: true, view: '2d', p: 0 });
  });
}

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('unit:workspace-3d', () => {
  it('the 3D button opens the workspace on the same data, morphs in; Esc closes it at once', async () => {
    const engine = fakeEngine();
    const api = new StubApi();
    const queries = vi.spyOn(api, 'queryRange');
    mount(engine, api);
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    const button = screen.getByRole('button', { name: '3D view' });
    await userEvent.click(button);
    const dialog = await screen.findByRole('dialog', { name: 'Queries per second' });
    expect(engine.frames).toHaveLength(2);
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    // The panel's own data, by reference: nothing is queried.
    expect(ws.last('setData')?.[0]).toBe(DATA);
    expect(queries).not.toHaveBeenCalled();
    ready(ws);
    await waitFor(() => {
      expect(views(ws)).toContainEqual(['3d', 'morph']);
    });
    expect(views(panel)).toEqual([]);
    act(() => {
      ws.emit('view3d', { available: true, view: '3d', p: 1, style: 'waterfall' });
    });
    // The look toggle.
    await userEvent.click(screen.getByRole('radio', { name: 'Perspective' }));
    expect(ws.last('setView3dStyle')).toEqual(['perspective']);
    // Esc (owner decision 2026-12-01): the modal goes at once, never waiting on the chart, which
    // stops drawing at once and is torn down once the modal is gone.
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(ws.calls.some((c) => c.method === 'freeze')).toBe(true);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(views(ws).at(-1)).toEqual(['3d', 'morph']);
    await waitFor(() => {
      expect(ws.disposed).toBe(1);
    });
    // Focus returns to the panel's 3D button.
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
    expect(views(panel)).toEqual([]);
  });

  it('a workspace that fails to load says so in its dialog, and the panel stays (#769)', async () => {
    const user = userEvent.setup();
    let online = false;
    workspaceLoader.reset(async () => {
      if (!online) throw new Error('offline');
      return (await import('./Chart3DWorkspace')).Chart3DWorkspace;
    });
    try {
      const engine = fakeEngine();
      mount(engine, new StubApi());
      const panel = engine.frames[0];
      if (panel === undefined) throw new Error('no frame');
      ready(panel);
      const button = screen.getByRole('button', { name: '3D view' });
      await user.click(button);
      const failed = await screen.findByRole('dialog', { name: 'Queries per second' });
      expect(await screen.findByRole('alert')).toHaveTextContent("couldn't be loaded");
      expect(failed).toContainElement(document.activeElement as HTMLElement);
      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });
      await waitFor(() => {
        expect(button).toHaveFocus();
      });
      expect(panel.disposed).toBe(0);

      await user.click(button);
      const retry = await screen.findByRole('button', { name: 'Retry' });
      online = true;
      retry.focus();
      await user.keyboard('{Enter}');
      await waitFor(() => {
        expect(engine.frames).toHaveLength(2);
      });
      const dialog = screen.getByRole('dialog', { name: 'Queries per second' });
      await waitFor(() => {
        expect(dialog).toContainElement(document.activeElement as HTMLElement);
      });
      expect(screen.queryByRole('alert')).toBeNull();
      await user.keyboard('{Escape}');
      await waitFor(() => {
        expect(screen.queryByRole('dialog')).toBeNull();
      });
      await waitFor(() => {
        expect(button).toHaveFocus();
      });
    } finally {
      workspaceLoader.reset();
    }
  });

  it('`T` on the panel opens it; Close reverses and closes; focus stays in the dialog', async () => {
    const engine = fakeEngine();
    mount(engine, new StubApi());
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    const slider = screen.getByRole('slider');
    fireEvent.keyDown(slider, { key: 't' });
    const dialog = await screen.findByRole('dialog');
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    ready(ws);
    expect(dialog.contains(document.activeElement)).toBe(true);
    // `T` inside the workspace does not open another one.
    const wsSlider = dialog.querySelector<HTMLElement>('[role="slider"]');
    if (wsSlider === null) throw new Error('no workspace slider');
    fireEvent.keyDown(wsSlider, { key: 't' });
    expect(engine.frames).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    act(() => {
      ws.emit('view3d', { available: true, view: '2d', p: 0 });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('Close never waits on the chart, however often the host re-renders', async () => {
    // The 3D Close that was slow or stuck (owner bug 2026-12-01): every 3D state re-rendered the
    // board panel, each re-render asked for the morph out again (restarting it), and the modal
    // waited for it. Now the modal goes at once and the chart only stops drawing.
    const engine = fakeEngine();
    mount(engine, new StubApi(), 'rerendering');
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    await userEvent.click(screen.getByRole('button', { name: '3D view' }));
    await screen.findByRole('dialog');
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    ready(ws);
    act(() => {
      ws.emit('view3d', { available: true, view: '3d', p: 1, style: 'waterfall' });
    });
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    act(() => {
      ws.emit('view3d', { available: true, view: '3d', p: 1, style: 'waterfall' });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(views(ws).filter(([v]) => v === '2d')).toEqual([]);
    // The host hears the chart is back in 2D (a board panel's comparison layers end).
    expect(document.querySelector('[data-host-p]')?.getAttribute('data-host-p')).toBe('0');
    expect(ws.calls.filter((c) => c.method === 'freeze').length).toBeGreaterThan(0);
    // The console lines of the close: the reason, then hidden and teardown with their times.
    await waitFor(() => {
      expect(ws.disposed).toBe(1);
    });
    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines[0]).toBe('pulsus 3d: close button');
    expect(lines.some((l) => /^pulsus 3d: close hidden in \d+ ms$/.test(l))).toBe(true);
    expect(lines.some((l) => /^pulsus 3d: close teardown in \d+ ms$/.test(l))).toBe(true);
  });

  it('Close closes even when the chart never comes back to 2D (a busy engine)', async () => {
    const engine = fakeEngine();
    mount(engine, new StubApi());
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    await userEvent.click(screen.getByRole('button', { name: '3D view' }));
    await screen.findByRole('dialog');
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    ready(ws);
    act(() => {
      ws.emit('view3d', { available: true, view: '3d', p: 1, style: 'waterfall' });
    });
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    // The engine never acknowledges: the modal still closes, on its own timer (`CLOSE_UNMOUNT_MS`,
    // the morph and 40 ms). The limit is for a busy host; a close that takes seconds still fails.
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    }, LATE);
  });

  it('the header shows the title with a 3D tag, on the glass material', async () => {
    // Owner decision 2026-11-30: the chart's title and a small "3D" tag (decorative: the dialog's
    // name stays the title); the modal surface is the glass material, so the board shows faintly.
    const engine = fakeEngine();
    mount(engine, new StubApi());
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    await userEvent.click(screen.getByRole('button', { name: '3D view' }));
    const dialog = await screen.findByRole('dialog', { name: 'Queries per second' });
    const heading = screen.getByRole('heading', { name: 'Queries per second' });
    const tag = heading.querySelector('[data-tag]');
    expect(tag?.textContent).toBe('3D');
    expect(tag?.getAttribute('aria-hidden')).toBe('true');
    expect(dialog.closest('[data-material="glass"]')).not.toBeNull();
  });

  it('the screen-reader summary names the lanes in 3D only', async () => {
    const engine = fakeEngine();
    mount(engine, new StubApi());
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    await userEvent.click(screen.getByRole('button', { name: '3D view' }));
    const dialog = await screen.findByRole('dialog');
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    ready(ws);
    const canvas = (): string =>
      dialog.querySelector('canvas:not([aria-hidden])')?.getAttribute('aria-label') ?? '';
    expect(canvas()).not.toContain('Lanes:');
    act(() => {
      ws.emit('view3d', { available: true, view: '3d', p: 1, style: 'waterfall' });
    });
    await waitFor(() => {
      expect(canvas()).toContain('Lanes: (no labels).');
    });
  });

  it('the workspace names its lanes as the legend would; the panel sends no names', async () => {
    const two: FrameData = {
      kind: 'series',
      series: ['select', 'insert'].map((op, i) => ({
        key: `00000000000000b${String(i)}`,
        labels: { instance: 'dev-pulsusdb-01:9100', series: op },
        timestamps: new Float64Array([FROM]),
        values: new Float64Array([1]),
      })),
    };
    const engine = fakeEngine();
    mount(engine, new StubApi(), undefined, two);
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    const names = (f: FakeFrame): unknown =>
      (f.last('setSpec')?.[0] as { laneNames?: Record<string, string> }).laneNames;
    expect(names(panel)).toBeUndefined();
    await userEvent.click(screen.getByRole('button', { name: '3D view' }));
    const dialog = await screen.findByRole('dialog');
    const ws = engine.frames[1];
    if (ws === undefined) throw new Error('no workspace frame');
    expect(names(ws)).toEqual({ '00000000000000b0': 'select', '00000000000000b1': 'insert' });
    ready(ws);
    act(() => {
      ws.emit('view3d', { available: true, view: '3d', p: 1, style: 'waterfall' });
    });
    // The summary reads the same names.
    await waitFor(() => {
      expect(
        dialog.querySelector('canvas:not([aria-hidden])')?.getAttribute('aria-label'),
      ).toContain('Lanes: select, insert.');
    });
  });

  it('the Labels option lays the lane labels along the lanes or facing you, kept for the session', async () => {
    const engine = fakeEngine();
    mount(engine, new StubApi());
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    const button = screen.getByRole('button', { name: '3D view' });
    await userEvent.click(button);
    await screen.findByRole('dialog');
    const ws = (): FakeFrame => {
      const f = engine.frames.at(-1);
      if (f === undefined) throw new Error('no workspace frame');
      return f;
    };
    const labels = (): unknown => (ws().last('setSpec')?.[0] as { laneLabels?: string }).laneLabels;
    // Along the lanes by default (absent from the spec).
    expect(screen.getByRole('radio', { name: 'Along lanes' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    expect(labels()).toBeUndefined();
    await userEvent.click(screen.getByRole('radio', { name: 'Facing you' }));
    await waitFor(() => {
      expect(labels()).toBe('facing');
    });
    // Close, then open again: the choice is kept.
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    act(() => {
      ws().emit('view3d', { available: true, view: '2d', p: 0 });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await userEvent.click(button);
    await screen.findByRole('dialog');
    expect(screen.getByRole('radio', { name: 'Facing you' }).getAttribute('aria-checked')).toBe(
      'true',
    );
    await waitFor(() => {
      expect(labels()).toBe('facing');
    });
    // Back to along for the other tests (the choice is module state).
    await userEvent.click(screen.getByRole('radio', { name: 'Along lanes' }));
  });

  it('lists at most 50 lane names, then counts the rest', () => {
    const series = Array.from({ length: 53 }, (_, i) => ({
      key: i.toString(16).padStart(16, '0'),
      labels: { pod: `p${String(i)}` },
      timestamps: new Float64Array([FROM]),
      values: new Float64Array([1]),
    }));
    const text = lanesText({ kind: 'series', series });
    expect(text.startsWith('Lanes: {pod="p0"}, {pod="p1"}')).toBe(true);
    expect(text).toContain('{pod="p49"}, and 3 more.');
    expect(text).not.toContain('p50');
  });

  it('on Canvas 2D the 3D button is disabled and opens nothing', () => {
    const engine = fakeEngine();
    mount(engine, new StubApi());
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    act(() => {
      panel.emit('a11y', SUMMARY);
      panel.emit('view3d', { available: false, view: '2d', p: 0 });
    });
    const button = screen.getByRole('button', { name: '3D view' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(button, { key: 't' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('unit:workspace-3d in a host action row', () => {
  const tool = (): HTMLElement =>
    screen.getByRole('button', { name: 'View in 3D: Queries per second' });

  it('the host shows the 3D tool instead of the chart key; it opens the workspace', async () => {
    const engine = fakeEngine();
    mount(engine, new StubApi(), LINE);
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    expect(screen.queryByRole('button', { name: '3D view' })).toBeNull();
    const button = tool();
    expect(button.hasAttribute('data-view3d-button')).toBe(true);
    expect(button.closest('[data-tools]')).not.toBeNull();
    expect(button.parentElement?.getAttribute('title')).toBe('View in 3D (T)');
    await userEvent.click(button);
    await screen.findByRole('dialog', { name: 'Queries per second' });
    expect(engine.frames).toHaveLength(2);
    expect(views(panel)).toEqual([]);
  });

  it('`T` on the chart still opens the workspace', async () => {
    const engine = fakeEngine();
    mount(engine, new StubApi(), LINE);
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    ready(panel);
    fireEvent.keyDown(screen.getByRole('slider'), { key: 't' });
    await screen.findByRole('dialog');
  });

  it('is disabled with the reason on Canvas 2D', () => {
    const engine = fakeEngine();
    mount(engine, new StubApi(), LINE);
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    act(() => {
      panel.emit('a11y', SUMMARY);
      panel.emit('view3d', { available: false, view: '2d', p: 0 });
    });
    const button = tool() as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.getAttribute('title')).toBe('3D needs the GPU engine');
    const why = button.getAttribute('aria-describedby') ?? '';
    expect(document.getElementById(why)?.textContent).toBe('3D needs the GPU engine');
  });

  it('is hidden for a kind without a 3D form', () => {
    const engine = fakeEngine();
    mount(engine, new StubApi(), {
      kind: 'stat',
      title: 'Queries per second',
      unit: { kind: 'none' },
    });
    const panel = engine.frames[0];
    if (panel === undefined) throw new Error('no frame');
    act(() => {
      panel.emit('view3d', { available: true, view: '2d', p: 0 });
    });
    expect(screen.queryByRole('button', { name: 'View in 3D: Queries per second' })).toBeNull();
    expect(document.querySelector('[data-view3d-button]')).toBeNull();
  });
});
