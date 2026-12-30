// unit:prom-page-previews: the small charts in the rows and on the tiles of the PromQL page (T07-038, T09 §4.9).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromPreview } from '../../../api/promBrowse';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
import { ApiError } from '../../../api/types';
import { STILL_MS } from '../../../explore/prom/usePreviews';
import { openExplore, range, spyRange, S1, url } from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { card, later, listApi, openProm, press, row } from '../../../test/promPageKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
});
afterEach(cleanup);

const place = (name: string): HTMLElement | null =>
  card('metric').querySelector(`[data-key="${name}"] [data-mini]`);
const tiles = () =>
  within(screen.getByText(/^Start anywhere/).parentElement ?? document.body).getAllByRole('button');
const drawn = (el: Element | null | undefined) => el?.querySelector('[data-mini-line]') ?? null;
const rested = () => later(STILL_MS + 60);

describe('unit:prom-page-previews', () => {
  it('rows in sight and tiles have their charts, from the same few reads', async () => {
    const { api, lists } = listApi();
    await openProm(undefined, { api });
    expect(drawn(place('http_requests_total'))).toBeNull();
    // The room is there before the chart.
    expect(place('http_requests_total')).not.toBeNull();
    await rested();
    await waitFor(() => {
      expect(drawn(place('http_requests_total'))).not.toBeNull();
    });
    expect(tiles()).toHaveLength(8);
    for (const t of tiles()) expect(drawn(t)).not.toBeNull();
    const asked = lists.previews.mock.calls.map((c) => c[1].names);
    // jsdom has no sizes: a list is taken for 480 px high.
    expect(asked.map((n) => n.length)).toEqual([12, 6]);
    expect(new Set(asked.flat()).size).toBe(18);
    expect(lists.previews.mock.calls[0]?.[1].matchers).toEqual([]);
  });

  it('the number of series is said on pointing, with what is drawn, and to a screen reader', async () => {
    await openProm();
    await rested();
    const words =
      /^18\d series\. The chart is their rate, added up\.$|^[\d,]+ series\. The chart is their rate, added up\.$/;
    await waitFor(() => {
      expect(place('http_requests_total')?.dataset['tip']).toMatch(words);
    });
    expect(await row('metric', 'http_requests_total, counter')).toHaveAccessibleDescription(words);
    expect(place('http_request_duration_seconds')?.dataset['tip']).toMatch(/each second\.$/);
    expect(place('container_memory_cache')?.dataset['tip']).toMatch(/their average\.$/);
    // No number stands in the row.
    expect((await row('metric', 'http_requests_total, counter')).textContent).not.toMatch(/\d/);
    const [tile] = tiles();
    expect(tile).toHaveAccessibleName('http_requests_total, counter');
    expect(tile).toHaveAccessibleDescription(/Total HTTP requests\.\s.*rate, added up/);
  });

  it('without a chart the place is empty and says why, quietly; a tile has its description', async () => {
    const why: Record<string, PromPreview['reason']> = {
      http_requests_total: 'too_many',
      http_request_duration_seconds: 'no_data',
      http_requests_in_flight: 'failed',
    };
    const { api } = listApi({
      previews: async (t, a, s) =>
        (await stubPromBrowse.previews(t, a, s)).map((p) => {
          const reason = why[p.name];
          return reason === undefined ? p : { name: p.name, points: null, reason };
        }),
    });
    await openProm(undefined, { api });
    await rested();
    await waitFor(() => {
      expect(place('http_requests_total')?.dataset['tip']).toMatch(
        /^[\d,]+ series, too many for a small chart\.$/,
      );
    });
    expect(place('http_request_duration_seconds')?.dataset['tip']).toMatch(/ series\. No data /);
    expect(place('http_requests_in_flight')?.dataset['tip']).toMatch(/couldn’t be read\.$/);
    expect(drawn(place('http_requests_in_flight'))).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    const [tile] = tiles();
    expect(drawn(tile)).toBeNull();
    expect(tile).toHaveTextContent('Total HTTP requests.');
  });

  it('they fail alone: the lists and the query go on', async () => {
    const { api, lists } = listApi({
      previews: () => Promise.reject(new ApiError('unavailable', 'down')),
    });
    const p = await openProm(undefined, { api });
    await rested();
    await press('metric', 'http_requests_in_flight, gauge');
    await waitFor(() => {
      expect(p.text()).toContain('http_requests_in_flight');
    });
    expect(lists.previews.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('is about the filters that were chosen; the lines stay until the new ones come', async () => {
    let hold: (() => void) | null = null;
    const { api, lists } = listApi({
      previews: async (t, a, s) => {
        if (a.matchers.length > 0)
          await new Promise<void>((r) => {
            hold = r;
          });
        return stubPromBrowse.previews(t, a, s);
      },
    });
    await openProm(undefined, { api });
    await rested();
    const before = drawn(place('http_requests_in_flight'))?.innerHTML;
    expect(before).toBeDefined();
    await press('label', /^service,/);
    await press('value', /^service checkout/);
    await later(STILL_MS + 200);
    expect(lists.previews.mock.lastCall?.[1].matchers).toEqual([
      { label: 'service', op: '=', value: 'checkout' },
    ]);
    expect(drawn(place('http_requests_in_flight'))?.innerHTML).toBe(before);
    act(() => hold?.());
    await later(20);
    expect(drawn(place('http_requests_in_flight'))).not.toBeNull();
    // The number of series is that of the whole metric.
    expect(place('http_requests_in_flight')?.dataset['tip']).toMatch(
      /^[\d,]+ series in all\. The chart is the average of those that fit\.$/,
    );
  });

  it('over more than a day it says that the last 24 hours are drawn', async () => {
    openExplore(url(undefined, '', 'demo', 'from=now-7d&to=now'));
    await row('metric', 'http_requests_in_flight, gauge');
    await rested();
    await waitFor(() => {
      expect(place('http_requests_in_flight')?.dataset['tip']).toMatch(/last 24 hours only\.$/);
    });
  });

  it('those that don’t fit have none, and a refresh asks for none', async () => {
    const { api, lists } = listApi();
    const calls = spyRange(api, [S1, range([])]);
    await openProm('rate(http_requests_total[5m])', { api });
    act(() => {
      resizeAll(1000, 240);
    });
    await rested();
    await rested();
    // The chosen one too.
    await waitFor(() => {
      expect(drawn(place('http_requests_total'))).not.toBeNull();
    });
    const n = lists.previews.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await rested();
    expect(calls.length).toBeGreaterThan(1);
    expect(lists.previews).toHaveBeenCalledTimes(n);
  });

  it('a function first: metrics that don’t fit it aren’t read', async () => {
    const { api, lists } = listApi();
    await openProm(undefined, { api });
    await press('function', /^histogram_quantile, /);
    const open = await row('metric', / without these$/);
    await rested();
    lists.previews.mockClear();
    fireEvent.click(open);
    await rested();
    const gauge = card('metric').querySelector('[data-state="dim"] [data-mini]');
    expect(card('metric').querySelector('[data-state="dim"]')).not.toBeNull();
    expect(gauge).toBeNull();
    expect(lists.previews).not.toHaveBeenCalled();
  });
});
