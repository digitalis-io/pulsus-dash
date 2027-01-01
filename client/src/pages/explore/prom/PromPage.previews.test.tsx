// unit:prom-page-previews: the small charts in the rows and on the tiles of the PromQL page (T07-038, T09 §4.9).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromPreview } from '../../../api/promBrowse';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
import { ApiError } from '../../../api/types';
import { REST_MS } from '../../../explore/lists/rest';
import { STILL_MS } from '../../../explore/prom/usePreviews';
import { openExplore, range, setDraft, spyRange, S1, url } from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { card, later, listApi, openProm, press, row, search } from '../../../test/promPageKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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
    expect(tiles()).toHaveLength(24);
    await waitFor(() => {
      const without = tiles().filter((t) => drawn(t) === null);
      // The stub has no line for it.
      expect(without.map((t) => t.getAttribute('aria-label'))).toEqual([
        'queue_depth, type not known',
      ]);
    });
    const asked = lists.previews.mock.calls.map((c) => c[1].names);
    // jsdom has no sizes: a list is taken for 480 px high, and all tiles are in sight.
    expect(asked.map((n) => n.length)).toEqual([12, 12]);
    expect(new Set(asked.flat()).size).toBe(24);
    expect(lists.previews.mock.calls[0]?.[1].matchers).toEqual([]);
  });

  it('of the tiles only those in sight are read, and those that are scrolled to', async () => {
    let scrolled = 0;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      const isTile = this.tagName === 'LI' && this.querySelector('[data-type]') !== null;
      const i = isTile ? [...(this.parentElement?.children ?? [])].indexOf(this) : 0;
      return new DOMRect(0, isTile ? Math.floor(i / 3) * 172 - scrolled : 0, 300, 500);
    });
    try {
      await openProm();
      await rested();
      await waitFor(() => {
        expect(drawn(tiles()[8])).not.toBeNull();
      });
      // The list beside them is taken for 480 px high: 18 rows.
      expect(drawn(tiles()[23])).toBeNull();
      scrolled = 1000;
      fireEvent.scroll(tiles()[0]?.closest('ul') as Element);
      await rested();
      await waitFor(() => {
        expect(drawn(tiles()[23])).not.toBeNull();
      });
    } finally {
      vi.restoreAllMocks();
    }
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
      // As it is asked for.
      http_request_duration_seconds_bucket: 'no_data',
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
    await rested();
    lists.previews.mockClear();
    fireEvent.click(open);
    await rested();
    const gauge = card('metric').querySelector('[data-state="dim"] [data-mini]');
    expect(card('metric').querySelector('[data-state="dim"]')).not.toBeNull();
    expect(gauge).toBeNull();
    expect(lists.previews).not.toHaveBeenCalled();
  });

  it('on a phone the tiles follow a filter and a range that are chosen under another tab', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('700px'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const { api, lists } = listApi();
    const p = await openProm(undefined, { api });
    await rested();
    fireEvent.click(screen.getByRole('radio', { name: /^Labels/ }));
    await press('label', /^service,/);
    fireEvent.click(screen.getByRole('radio', { name: /^Values/ }));
    lists.previews.mockClear();
    await press('value', /^service checkout/);
    await later(STILL_MS + 200);
    const last = () => lists.previews.mock.lastCall?.[1];
    expect(last()?.matchers).toEqual([{ label: 'service', op: '=', value: 'checkout' }]);
    const tile = () =>
      document.querySelector(
        'main [data-tip-title="http_requests_total"], section [data-tip-title="http_requests_total"]',
      );
    expect((tile() as HTMLElement).dataset['tip']).toMatch(/of those that fit, added up\.$/);
    lists.previews.mockClear();
    await act(() => p.router.navigate(url(p.text(), '', 'demo', 'from=now-7d&to=now')));
    await rested();
    const { fromMs, toMs } = last() ?? { fromMs: 0, toMs: 0 };
    expect(toMs - fromMs).toBe(7 * 86_400_000);
  });

  it('a histogram that the source knows by its buckets alone is asked for by them', async () => {
    const { api, lists } = listApi({
      // As the server: without an entry for it the base name says nothing, and has no series.
      previews: async (t, a, s) =>
        (await stubPromBrowse.previews(t, a, s)).map((p) =>
          p.name === 'http_request_duration_seconds'
            ? { name: p.name, points: null, reason: 'no_data' }
            : p,
        ),
    });
    await openProm(undefined, { api });
    await rested();
    await waitFor(() => {
      expect(drawn(place('http_request_duration_seconds'))).not.toBeNull();
    });
    expect(drawn(tiles()[1])).not.toBeNull();
    const names = lists.previews.mock.calls.flatMap((c) => c[1].names);
    expect(names).toContain('http_request_duration_seconds_bucket');
    expect(names).not.toContain('http_request_duration_seconds');
  });

  it('of two metrics with other filters only the first has a chart, and the other says why', async () => {
    const { api, lists } = listApi();
    await openProm('up{job="shop"} / payments_pool_waiting{state="idle"}', { api });
    await rested();
    await waitFor(() => {
      expect(drawn(place('up'))).not.toBeNull();
    });
    expect(drawn(place('payments_pool_waiting'))).toBeNull();
    expect(place('payments_pool_waiting')?.dataset['tip']).toMatch(/other filters/);
    expect(lists.previews.mock.calls.flatMap((c) => c[1].names)).not.toContain(
      'payments_pool_waiting',
    );
    cleanup();
    await openProm('payments_pool_waiting{service="cart"} / up{service="cart"}', { api });
    await rested();
    expect(place('up')?.dataset['tip']).not.toMatch(/other filters/);
  });

  it('one metric on both sides with other filters has the chart of the first, as in a share of errors', async () => {
    const { api } = listApi();
    await openProm(
      'sum(rate(http_requests_total{code="500"}[5m])) / sum(rate(http_requests_total[5m]))',
      { api },
    );
    await rested();
    await waitFor(() => {
      expect(drawn(place('http_requests_total'))).not.toBeNull();
    });
    expect(place('http_requests_total')?.dataset['tip']).not.toMatch(/other filters/);
  });

  it('a second metric put beside the first by a press: a chart with the same filters, none without them', async () => {
    const user = userEvent.setup();
    const { api } = listApi();
    const beside = async (without: boolean) => {
      const p = await openProm('cache_hits_total{service="cart"}', { api });
      search('function', 'divided');
      await user.click(await row('function', /^\/, divided by another/));
      await user.type(await screen.findByRole('searchbox'), 'cache misses');
      await user.click(await screen.findByRole('option', { name: /^cache_misses_total/ }));
      const filter = await screen.findByRole('checkbox', { name: 'service cart' });
      if (without) await user.click(filter);
      const add = await screen.findByRole('button', { name: 'Add' });
      await waitFor(() => {
        expect(add).toBeEnabled();
      });
      await user.click(add);
      await waitFor(() => {
        expect(p.text()).toContain('cache_misses_total');
      });
      await rested();
      await waitFor(() => {
        expect(drawn(place('cache_hits_total'))).not.toBeNull();
      });
    };
    await beside(false);
    await waitFor(() => {
      expect(drawn(place('cache_misses_total'))).not.toBeNull();
    });
    cleanup();
    await beside(true);
    expect(drawn(place('cache_misses_total'))).toBeNull();
    expect(place('cache_misses_total')?.dataset['tip']).toMatch(/other filters/);
  });

  it('a metric that lends a label has no chart where the first is filtered; without filters both have', async () => {
    const { api } = listApi();
    for (const filter of ['', '{press="press-1"}']) {
      const p = await openProm(`rate(press_strokes_total${filter}[5m])`, {
        api,
        tenant: 'sandbox',
      });
      await press('label', 'Group by firmware');
      await waitFor(() => {
        expect(p.text()).toContain('press_firmware_info');
      });
      await rested();
      await waitFor(() => {
        expect(drawn(place('press_strokes_total'))).not.toBeNull();
      });
      if (filter === '')
        await waitFor(() => {
          expect(drawn(place('press_firmware_info'))).not.toBeNull();
        });
      else expect(place('press_firmware_info')?.dataset['tip']).toMatch(/other filters/);
      cleanup();
    }
  });

  it('half-typed names and words are not read', async () => {
    const { api, lists } = listApi();
    await openProm('up', { api });
    await rested();
    await rested();
    lists.previews.mockClear();
    for (const q of ['batch', 'batch_task', 'batch_task_0500', 'batch_task_0500_seconds']) {
      setDraft(q);
      await later(STILL_MS + 40);
    }
    const asked = () => lists.previews.mock.calls.flatMap((c) => c[1].names);
    // Other rows came into sight when `up` left the top.
    expect(asked().filter((n) => !/^batch_task_00|^[^b]/.test(n))).toEqual([]);
    await waitFor(() => {
      expect(asked().filter((n) => !/^batch_task_00|^[^b]/.test(n))).toEqual([
        'batch_task_0500_seconds',
      ]);
    });
    lists.previews.mockClear();
    for (const w of ['task_00', 'task_001', 'task_0011']) {
      search('metric', w);
      await later(STILL_MS + 40);
    }
    expect(lists.previews).not.toHaveBeenCalled();
    await later(REST_MS);
    expect(lists.previews.mock.calls[0]?.[1].names).toEqual(['batch_task_0011_seconds']);
  });

  it('a hint that shows says what a chart is as soon as it is there', async () => {
    let give: () => void = () => undefined;
    const { api } = listApi({
      previews: async (t, a, s) => {
        await new Promise<void>((r) => {
          give = r;
        });
        return stubPromBrowse.previews(t, a, s);
      },
    });
    await openProm(undefined, { api });
    await rested();
    fireEvent.pointerOver(place('http_requests_total') as Element);
    expect(screen.getByRole('tooltip')).toHaveTextContent(/series\.$/);
    give();
    await waitFor(() => {
      expect(screen.getByRole('tooltip')).toHaveTextContent(/The chart is their rate/);
    });
  });
});
