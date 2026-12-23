/**
 * #652: a PromQL panel's width arriving renders it once. Its LogQL run is inactive and takes no
 * width, so no state update while rendering runs the panel's run hooks a second time.
 */
import { act, render } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';
import { StubApi } from '../api/StubApi';
import type { DataPanelSpec } from '../api/types';
import { Providers } from '../app/providers';
import { createClock } from '../state/clock';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { BoardRunProvider } from './boardRun';
import { usePanelRun } from './usePanelRun';

const panel: DataPanelSpec = {
  id: 'p-1',
  title: 'p-1',
  grid: { x: 0, y: 0, w: 6, h: 6 },
  query: { lang: 'promql', text: 'up' },
  vis: { kind: 'line' },
};

describe('panel run renders (#652)', () => {
  it('a PromQL panel renders once as its width arrives', () => {
    installResizeObserver();
    let renders = 0;
    let setWidth: (w: number | null) => void = () => undefined;
    function Run() {
      const [widthPx, set] = useState<number | null>(null);
      setWidth = set;
      renders += 1;
      usePanelRun({ tenant: 'demo', panel, text: 'up', enabled: false, widthPx });
      return null;
    }
    const router = createMemoryRouter(
      [
        {
          path: '/t/:tenant/x',
          element: (
            <BoardRunProvider tenant="demo" vars={new Map()} timeReady>
              <Run />
            </BoardRunProvider>
          ),
        },
      ],
      { initialEntries: ['/t/demo/x?from=now-1h&to=now&refresh=off'] },
    );
    const api = new StubApi();
    render(
      <Providers
        deps={{ api, queryClient: new QueryClient(), clock: createClock(() => 0), timeZone: 'UTC' }}
      >
        <RouterProvider router={router} />
      </Providers>,
    );
    renders = 0;
    act(() => {
      setWidth(600);
    });
    expect(renders).toBe(1);
  });
});
