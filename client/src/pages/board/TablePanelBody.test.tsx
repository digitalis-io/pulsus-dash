/** A table's empty answer (#888, VIZ-151): "No data"; a filter that hides every row keeps the grid. */
import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryRouter } from 'react-router';
import type { DataPanelSpec } from '../../api/types';
import type { PanelRun } from '../../boards/usePanelRun';
import { StubApi } from '../../api/StubApi';
import { Providers } from '../../app/providers';
import { QueryClient } from '@tanstack/react-query';
import { createClock } from '../../state/clock';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { R_A } from '../../test/rangeFixtures';
import { fromRange } from '../../vis/autovis';
import { TablePanelBody } from './TablePanelBody';

beforeEach(() => {
  installResizeObserver();
});

const NONE = { ...R_A, series: [] };
const run = (r: typeof R_A | null, extra: Partial<PanelRun> = {}): PanelRun => ({
  text: 'up',
  blocked: null,
  missing: [],
  tooMany: null,
  refusal: null,
  ready: true,
  outcome: r === null ? null : { key: [], planned: r.planned, result: fromRange(r) },
  error: null,
  diagnostics: [],
  fetching: false,
  stepMs: 5000,
  expanded: null,
  stream: null,
  placeholder: false,
  retry: () => undefined,
  store: 'off',
  rank: null,
  stale: [],
  ...extra,
});

function mount(runs: readonly PanelRun[], options?: DataPanelSpec['vis']['options']) {
  const panel: DataPanelSpec = {
    id: 'p-1',
    title: 'Hosts',
    grid: { x: 0, y: 0, w: 6, h: 6 },
    query: { lang: 'promql', text: 'up' },
    vis: { kind: 'table', ...(options === undefined ? {} : { options }) },
  };
  const refs = runs.map((r, i) => ({ ref: (['A', 'B'] as const)[i] ?? 'A', run: r }));
  const first = runs[0];
  if (first === undefined) throw new Error('no run');
  render(
    <MemoryRouter>
      <Providers
        deps={{
          api: new StubApi(),
          queryClient: new QueryClient(),
          clock: createClock(),
          timeZone: 'UTC',
        }}
      >
        <TablePanelBody
          panel={panel}
          title="Hosts"
          refs={refs}
          run={first}
          inspectorSource={false}
        />
      </Providers>
    </MemoryRouter>,
  );
}

describe('an empty table', () => {
  it('no rows is no data; nothing is said while a query is out or was another range’s', () => {
    mount([run(NONE), run(NONE)]);
    expect(screen.getByText('No data')).toBeInTheDocument();
    expect(screen.queryByRole('grid')).toBeNull();
  });

  it.each([
    ['one of two is out', [run(NONE), run(null)]],
    ['another range', [run(NONE, { moved: true })]],
  ])('%s: Loading', (_n, runs) => {
    mount(runs);
    expect(screen.getByText('Loading')).toBeInTheDocument();
    expect(screen.queryByText('No data')).toBeNull();
  });

  it('a string shows once every query has answered', () => {
    const text: PanelRun = {
      ...run(NONE),
      outcome: {
        key: [],
        planned: R_A.planned,
        result: { kind: 'string', value: 'hello', completeness: R_A.completeness },
      },
    };
    mount([text, run(null)]);
    expect(screen.getByText('Loading')).toBeInTheDocument();
    cleanup();
    mount([text, run(NONE)]);
    expect(screen.getByText('String result: hello')).toBeInTheDocument();
  });

  it('a filter that hides every row keeps the grid', () => {
    mount([run(R_A)], {
      filters: [{ field: 'instance', op: 'contains', text: 'zzz' }],
    });
    expect(screen.getByRole('grid', { name: 'Hosts' })).toBeInTheDocument();
    expect(screen.queryByText('No data')).toBeNull();
  });
});
