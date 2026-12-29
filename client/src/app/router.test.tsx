import { act, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ChartEngineContext } from '../engine/index';
import { fakeEngine } from '../test/fakeEngine';
import { installResizeObserver, resizeAll } from '../test/fakeResizeObserver';
import '../test/editorDom';
import { locationOf, renderApp } from '../test/renderApp';
import type { RouteObject } from 'react-router';
import { StubApi } from '../api/StubApi';
import { createClock } from '../state/clock';
import { QueryClient } from '@tanstack/react-query';
import { createAppRouter, createRoutes, type RouterDeps } from './router';

async function settled(
  router: ReturnType<typeof renderApp>['router'],
  path: string,
): Promise<void> {
  await waitFor(() => {
    expect(router.state.initialized).toBe(true);
    expect(router.state.navigation.state).toBe('idle');
    expect(router.state.location.pathname).toBe(path);
  });
}

describe('redirects and normalises', () => {
  it.each([
    ['/', '/t/demo/boards?from=now-1h&to=now&refresh=off'],
    ['/t/demo/admin', '/t/demo/admin?from=now-1h&to=now&refresh=off'],
    [
      '/t/demo/boards?from=2026-11-19T12:03:00.000Z&to=2026-11-19T13:03:00.000Z',
      '/t/demo/boards?from=2026-11-19T12%3A03%3A00.000Z&to=2026-11-19T13%3A03%3A00.000Z&refresh=off',
    ],
  ])('%s → %s (REPLACE)', async (url, want) => {
    const { router } = renderApp(url);
    await settled(router, want.split('?')[0] ?? '');
    expect(locationOf(router)).toBe(want);
    expect(router.state.historyAction).toBe('REPLACE');
  });
});

describe('router explore canonical', () => {
  it('the metrics route canonicalises q, vis and rate (REPLACE)', async () => {
    const { router } = renderApp(
      '/t/demo/query/promql?vis=radar&q=up&from=now-1h&to=now&refresh=off&q=x',
    );
    await settled(router, '/t/demo/query/promql');
    await waitFor(() => {
      expect(locationOf(router)).toBe('/t/demo/query/promql?from=now-1h&to=now&refresh=off&q=up');
    });
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it('unit:router-logs-params: the logs route canonicalises q, dir and wrap (REPLACE)', async () => {
    const { router } = renderApp('/t/demo/query/logql?wrap=yes&q=a');
    await settled(router, '/t/demo/query/logql');
    await waitFor(() => {
      expect(locationOf(router)).toBe('/t/demo/query/logql?from=now-1h&to=now&refresh=off&q=a');
    });
    expect(router.state.historyAction).toBe('REPLACE');
  });
});

describe("the query pages' old addresses", () => {
  const OLD = [
    [
      'explore/metrics?from=now-6h&to=now&refresh=30s&f=env%3Dprod&q=up%7Ba%3D%22b%22%7D&vis=bars#x',
      'query/promql?from=now-6h&to=now&refresh=30s&f=env%3Dprod&q=up%7Ba%3D%22b%22%7D&vis=bars#x',
    ],
    [
      'explore/logs?from=now-6h&to=now&refresh=30s&dir=forward&f=env%3Dprod&q=%7Ba%3D%22b%22%7D&wrap=on#x',
      'query/logql?from=now-6h&to=now&refresh=30s&dir=forward&f=env%3Dprod&q=%7Ba%3D%22b%22%7D&wrap=on#x',
    ],
    // A search that is not canonical is made so, and keeps the hash.
    ['explore/metrics?q=up&vis=radar#x', 'query/promql?from=now-1h&to=now&refresh=off&q=up#x'],
    ['explore/logs?q=a&wrap=yes#x', 'query/logql?from=now-1h&to=now&refresh=off&q=a#x'],
  ] as const;
  const at = (router: ReturnType<typeof renderApp>['router']): string =>
    locationOf(router) + router.state.location.hash;

  it.each(OLD)('opened: /t/demo/%s → %s (REPLACE)', async (from, to) => {
    const { router } = renderApp(`/t/demo/${from}`);
    await waitFor(() => {
      expect(at(router)).toBe(`/t/demo/${to}`);
    });
    expect(router.state.historyAction).toBe('REPLACE');
  });

  it.each(OLD.slice(0, 2))('pushed: Back from /t/demo/%s is the page before', async (from, to) => {
    const boards = '/t/demo/boards?from=now-6h&to=now&refresh=30s';
    const { router } = renderApp(boards);
    await settled(router, '/t/demo/boards');
    await act(async () => {
      await router.navigate(`/t/demo/${from}`);
    });
    await waitFor(() => {
      expect(at(router)).toBe(`/t/demo/${to}`);
    });
    await act(async () => {
      await router.navigate(-1);
    });
    await settled(router, '/t/demo/boards');
    expect(at(router)).toBe(boards);
  });
});

describe('tenant index keeps Context', () => {
  it('redirects to Boards with the canonical search', async () => {
    const { router } = renderApp('/t/demo?from=now-6h');
    await settled(router, '/t/demo/boards');
    expect(locationOf(router)).toBe('/t/demo/boards?from=now-6h&to=now&refresh=off');
    expect(router.state.historyAction).toBe('REPLACE');
  });
});

describe('in-app navigation pushes once', () => {
  it('a sidebar link pushes the canonical target', async () => {
    const { router, user } = renderApp('/t/demo/boards?from=now-6h&to=now&refresh=30s');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('link', { name: 'PromQL metrics' }));
    await settled(router, '/t/demo/query/promql');
    expect(router.state.historyAction).toBe('PUSH');
    expect(router.state.location.search).toBe('?from=now-6h&to=now&refresh=30s');
  });
});

describe('unknown tenant / path', () => {
  it.each([
    ['/t/other/boards', false],
    ['/t/demo/nope', true],
    ['/nope', false],
  ])('%s shows Page not found (in the shell: %s)', async (url, inShell) => {
    renderApp(url);
    if (inShell) {
      expect(
        await screen.findByRole('heading', { level: 1, name: 'Page not found' }),
      ).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    } else {
      expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
      expect(screen.queryByRole('navigation')).toBeNull();
    }
  });
});

describe('current nav item', () => {
  it('marks the board’s row in the tree on a board page, and nothing else', async () => {
    // Board panels measure their bodies (plan #64 §3.4).
    installResizeObserver();
    renderApp('/t/demo/board/b-1');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await screen.findByRole('heading', { level: 1, name: 'Service overview' });
    const row = await within(nav).findByRole('treeitem', { name: 'Service overview' });
    expect([...nav.querySelectorAll('[aria-current]')]).toEqual([row]);
    expect(row).toHaveAttribute('aria-current', 'page');
  });
});

describe('gallery route', () => {
  it('renders the forty-six gallery charts on stub data', async () => {
    installResizeObserver();
    const engine = fakeEngine();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <ChartEngineContext.Provider value={engine}>{children}</ChartEngineContext.Provider>
    );
    renderApp('/t/demo/dev/gallery?from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z', {
      wrapper,
    });
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Chart gallery' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      // The two stat tile entries (#174) and the three pies (#175) are entries of their own.
      expect(document.querySelectorAll('[data-gallery-id]')).toHaveLength(46);
    });
    // The five bar charts (#173 Part 2) mount their frames once their cells are measured.
    act(() => {
      resizeAll(600, 240);
    });
    expect(screen.getAllByRole('slider')).toHaveLength(33);
    expect(document.querySelectorAll('canvas')).toHaveLength(46);
    expect(engine.frames).toHaveLength(46);
  });
});

// Plan #66 Part A §3.12: the dev-only LogQL editor harness of the two benches.
describe('unit:router-dev-logql', () => {
  it('renders the LogQL editor with the q text', async () => {
    renderApp('/t/demo/dev/logql-editor?q=%7Ba%3D%22b%22%7D');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'LogQL editor bench' }),
    ).toBeInTheDocument();
    const host = await waitFor(() => {
      const el = [...document.querySelectorAll('[data-editor-host] > *')].find(
        (e) => e.shadowRoot !== null,
      );
      if (el?.shadowRoot?.firstElementChild === null || el === undefined)
        throw new Error('no editor');
      return el.shadowRoot?.firstElementChild as HTMLElement;
    });
    const box = within(host).getByRole('textbox', { name: 'LogQL query' });
    expect(box.textContent).toBe('{a="b"}');
  });
});

// Plan #66 Part B §2, B.2: the dev-only log stream harness, in dev and stub builds only.
describe('unit:router-dev-log-stream', () => {
  const ids = (routes: readonly RouteObject[]): string[] =>
    routes.flatMap((r) => [r.id ?? '', ...ids(r.children ?? [])]);

  it('renders the harness in the stub build', async () => {
    renderApp('/t/demo/dev/log-stream');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Log stream bench' }),
    ).toBeInTheDocument();
  });

  it('has no logStreamBench route in the http build', () => {
    const deps: RouterDeps = {
      api: {} as never,
      queryClient: {} as never,
      clock: {} as never,
      timeZone: 'UTC',
    };
    expect(ids(createRoutes(deps))).toContain('logStreamBench');
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_API_MODE', 'http');
    try {
      const http = ids(createRoutes(deps));
      expect(http).toContain('logs');
      expect(http).not.toContain('logStreamBench');
      expect(http).not.toContain('logqlBench');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// Plan #198 Part 3b §2: the widget gallery's Text pages (dev and stub builds only).
describe('unit:widget-gallery-route', () => {
  it('widget-text: the three Text bodies', async () => {
    installResizeObserver();
    renderApp('/t/demo/dev/widgets?page=widget-text');
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Widget gallery' }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(document.querySelectorAll('[data-widget-gallery] [data-text-body]')).toHaveLength(3);
    });
    // The board variable `env` is `prod` here (#788).
    expect(
      await screen.findByRole('heading', { level: 4, name: 'Checkout runbook (prod)' }),
    ).toBeInTheDocument();
  });

  it('widget-text-removals: the editor body lists 7 removals', async () => {
    installResizeObserver();
    renderApp('/t/demo/dev/widgets?page=widget-text-removals');
    await waitFor(() => {
      const lists = document.querySelectorAll('[data-text-removals]');
      expect(lists).toHaveLength(1);
      expect(lists[0]?.querySelectorAll('li')).toHaveLength(7);
    });
  });

  // Plan #216 Part 2a §4.6: the Board list pages.
  for (const [page, n] of [
    ['widget-board-list', 2],
    ['widget-board-list-search', 2],
    ['widget-board-list-states', 4],
  ] as const) {
    it(`${page}: ${String(n)} Board list bodies`, async () => {
      installResizeObserver();
      renderApp(`/t/demo/dev/widgets?page=${page}`);
      await waitFor(() => {
        expect(document.querySelectorAll('[data-widget-gallery] [data-board-list]')).toHaveLength(
          n,
        );
      });
    });
  }

  it('has no widgetGallery route in the http build', () => {
    const deps: RouterDeps = {
      api: {} as never,
      queryClient: {} as never,
      clock: {} as never,
      timeZone: 'UTC',
    };
    const ids = (routes: readonly RouteObject[]): string[] =>
      routes.flatMap((r) => [r.id ?? '', ...ids(r.children ?? [])]);
    expect(ids(createRoutes(deps))).toContain('widgetGallery');
    vi.stubEnv('DEV', false);
    vi.stubEnv('VITE_API_MODE', 'http');
    try {
      expect(ids(createRoutes(deps))).not.toContain('widgetGallery');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('chart route warm-up (#649)', () => {
  it('a board path warms before the session (bootstrap) answers', () => {
    const api = new StubApi();
    const getSession = vi
      .spyOn(api, 'getSession')
      .mockImplementation(() => new Promise(() => undefined));
    const warmRoute = vi.fn();
    const deps: RouterDeps = {
      api,
      queryClient: new QueryClient(),
      clock: createClock(() => 0),
      timeZone: 'UTC',
      warmRoute,
    };
    createAppRouter(deps, {
      kind: 'memory',
      initialEntries: ['/t/demo/board/b-1?from=now-1h&to=now'],
    });
    expect(warmRoute).toHaveBeenCalledWith('/t/demo/board/b-1');
    expect(getSession).toHaveBeenCalled();
  });

  it.each([
    ['a board', '/t/demo/board/b-1'],
    ['Explore › Metrics', '/t/demo/query/promql'],
  ])(
    'an in-tenant navigation from Boards to %s warms, the tenant loader reused (review r1)',
    async (_name, path) => {
      const warmRoute = vi.fn<(pathname: string) => void>();
      const deps: RouterDeps = {
        api: new StubApi(),
        queryClient: new QueryClient(),
        clock: createClock(() => 0),
        timeZone: 'UTC',
        warmRoute,
      };
      const search = '?from=now-1h&to=now&refresh=off';
      const router = createAppRouter(deps, {
        kind: 'memory',
        initialEntries: [`/t/demo/boards${search}`],
      });
      await waitFor(() => {
        expect(router.state.initialized).toBe(true);
        expect(router.state.navigation.state).toBe('idle');
      });
      const before = warmRoute.mock.calls.length;
      // The same search: React Router does not run the tenant loader again.
      await act(async () => {
        await router.navigate(`${path}${search}`);
      });
      expect(router.state.location.pathname).toBe(path);
      expect(warmRoute.mock.calls.slice(before).map((c) => c[0])).toContain(path);
      router.dispose();
    },
  );
});
