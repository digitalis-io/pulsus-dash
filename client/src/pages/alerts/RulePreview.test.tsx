/** unit:distinct-colours in a rule's preview (#888; T02-005, ADR-0095): its series are told apart by colour. */
import { render, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { beforeEach, expect, it } from 'vitest';
import { emptyDraft } from '../../alerts/draft';
import { StubApi } from '../../api/StubApi';
import type { RulePreview as Preview } from '../../api/types';
import { Providers } from '../../app/providers';
import type { VisSpec } from '../../engine/api';
import { seriesColourOf } from '../../engine/canvas2d/seriesColour';
import { ChartEngineContext } from '../../engine/index';
import { createClock } from '../../state/clock';
import { ser, W0, HOUR } from '../../test/exploreTestKit';
import { fakeEngine } from '../../test/fakeEngine';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { C0 } from '../../test/rangeFixtures';
import { T } from '../../test/renderApp';
import { RulePreview } from './RulePreview';

beforeEach(() => {
  installResizeObserver();
});

/** Two whose keys ask for one colour, and one of the next. */
const SERIES = [
  ser(0x11, { job: 'a' }, [1, 2]),
  ser(0x21, { job: 'b' }, [2, 3]),
  ser(0x32, { job: 'c' }, [3, 4]),
];
const DATA: Preview = {
  startMs: W0,
  endMs: W0 + HOUR,
  stepMs: 60_000,
  series: SERIES,
  completeness: C0,
  window: { from: W0, to: W0 + HOUR },
  planned: {
    language: 'promql',
    query: 'up',
    expanded: 'up',
    stepMs: 60_000,
    rateApplied: false,
    bytes: 2,
  },
};

it('unit:distinct-colours, a rule’s preview', async () => {
  const engine = fakeEngine();
  const router = createMemoryRouter(
    [
      {
        path: '/t/:tenant/x',
        element: (
          <ChartEngineContext.Provider value={engine}>
            <RulePreview
              draft={{
                ...emptyDraft('demo', 'demo', ''),
                queries: [{ ref: 'A', kind: 'query', text: 'up' }],
              }}
              data={DATA}
              error={null}
              fetching={false}
              runnable
              candidateStepMs={60_000}
            />
          </ChartEngineContext.Provider>
        ),
      },
    ],
    { initialEntries: ['/t/demo/x?from=now-1h&to=now&refresh=off'] },
  );
  render(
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
  await waitFor(() => {
    expect(engine.frames.at(-1)?.last('setSpec')).toBeDefined();
  });
  const spec = engine.frames.at(-1)?.last('setSpec')?.[0] as VisSpec;
  expect(SERIES.map((s) => seriesColourOf(spec, s))).toEqual([1, 3, 2]);
});
