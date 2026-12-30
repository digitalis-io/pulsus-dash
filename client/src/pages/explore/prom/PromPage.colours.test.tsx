/** unit:distinct-colours on the query page (#888; T02-005, ADR-0095): its chart and its table tell the series apart. */
import { waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { seriesColourOf } from '../../../engine/canvas2d/seriesColour';
import {
  lastSpec,
  openExplore,
  range,
  ready,
  ser,
  spyRange,
  url,
} from '../../../test/exploreTestKit';
import { installResizeObserver } from '../../../test/fakeResizeObserver';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
});

/** Two whose keys ask for one colour, and one of the next. */
const SERIES = [
  ser(0x11, { job: 'a' }, [1, 2]),
  ser(0x21, { job: 'b' }, [2, 3]),
  ser(0x32, { job: 'c' }, [3, 4]),
];

it.each(['line', 'bars'] as const)('unit:distinct-colours, a query drawn as %s', async (vis) => {
  const { api, engine } = openExplore(url('up', `&vis=${vis}`));
  spyRange(api, [range(SERIES)]);
  await ready();
  await waitFor(() => {
    expect(lastSpec(engine)?.kind).toBe(vis);
  });
  const spec = lastSpec(engine);
  if (spec === undefined) throw new Error('no spec');
  expect(SERIES.map((s) => seriesColourOf(spec, s))).toEqual([1, 3, 2]);
});
