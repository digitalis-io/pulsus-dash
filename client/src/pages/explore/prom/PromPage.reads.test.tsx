// unit:prom-typing-reads, unit:prom-reads, unit:prom-states, unit:prom-page-keys: when the lists of the PromQL page read,
// what they show when they can't, and the keys (T07-036, T07-037, T09 §4.9).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromBrowseApi } from '../../../api/promBrowse';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
import { ApiError } from '../../../api/types';
import { REST_MS } from '../../../explore/lists/rest';
import {
  openExplore,
  range,
  runButton,
  setDraft,
  spyRange,
  S1,
  url,
} from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import {
  card,
  field,
  later,
  listApi,
  openProm,
  press,
  row,
  rows,
  search,
  waitText,
} from '../../../test/promPageKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

const see = (state: 'visible' | 'hidden') => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
};
beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  see('visible');
});

describe('unit:prom-typing-reads', () => {
  it('20 keys in the query make one read once they rest; unchanged filters make none', async () => {
    const { api, lists } = listApi();
    await openProm(undefined, { api });
    await screen.findByRole('textbox', { name: 'PromQL query' });
    await later(100);
    lists.names.mockClear();
    const value = 'abcdefghijklmnopqrst';
    for (let i = 1; i <= value.length; i++) {
      setDraft(`{pod="${value.slice(0, i)}"}`);
      await later(5);
    }
    expect(lists.names).not.toHaveBeenCalled();
    await later(REST_MS + 80);
    // Metrics and labels under the one filter. All metrics, whose number stands beside those that fit, were read before.
    const asks = () => lists.names.mock.calls.filter((c) => c[1].only === undefined);
    const asked = asks().map((c) => [c[1].what, c[1].matchers[0]?.value]);
    expect(asked.toSorted()).toEqual([
      ['labels', value],
      ['metrics', value],
    ]);
    setDraft(`{ pod="${value}" }`);
    await later(REST_MS + 80);
    expect(asks()).toHaveLength(2);
  });

  it('a search asks once it rests and lets go of the one before; a press asks at once', async () => {
    let gone = 0;
    const { api, lists } = listApi({
      values: (t, a, signal) =>
        a.find === undefined
          ? stubPromBrowse.values(t, a, signal)
          : new Promise((_r, reject) => {
              signal?.addEventListener('abort', () => {
                gone++;
                reject(new DOMException('', 'AbortError'));
              });
            }),
    });
    await openProm(undefined, { api });
    const texts = () =>
      lists.values.mock.calls.flatMap((c) => (c[1].wait === false ? [] : [c[1].find]));
    for (const w of ['c', 'ch', 'che']) search('value', w);
    expect(texts()).toEqual([]);
    await later(REST_MS + 80);
    expect(texts()).toEqual(['che']);
    search('value', 'chec');
    await later(REST_MS + 80);
    expect([texts().length, gone]).toEqual([2, 1]);
    search('value', '');
    await press('label', /^service,/);
    await row('value', /^service checkout/);
    lists.names.mockClear();
    await press('value', /^service checkout/);
    await later(20);
    expect(lists.names).toHaveBeenCalled();
  });
});

describe('unit:prom-reads', () => {
  it('at most four at once, and a refresh reads the query alone', async () => {
    let running = 0;
    let most = 0;
    const slow =
      (f: (...a: unknown[]) => Promise<unknown>) =>
      async (...a: unknown[]): Promise<unknown> => {
        most = Math.max(most, ++running);
        await new Promise((r) => setTimeout(r, 15));
        running--;
        return f(...a);
      };
    const own = Object.fromEntries(
      Object.entries(stubPromBrowse).map(([k, f]) => [k, slow(f as never)]),
    ) as Partial<PromBrowseApi>;
    const { api, lists } = listApi(own);
    const calls = spyRange(api, [S1]);
    await openProm('http_requests_in_flight', { api });
    act(() => {
      resizeAll(1000, 240);
    });
    const counts = () => Object.values(lists).map((f) => f.mock.calls.length);
    // The small charts come last, later on a busy machine.
    let before: number[];
    do {
      before = counts();
      await later(400);
    } while (before.join() !== counts().join());
    expect(most).toBeLessThanOrEqual(4);
    expect(most).toBeGreaterThan(1);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await later(150);
    expect(calls).toHaveLength(2);
    expect(counts()).toEqual(before);
  });

  it('a tab that nobody sees reads nothing', async () => {
    see('hidden');
    const { api, lists } = listApi();
    openExplore(url('up'), { api });
    await screen.findByRole('grid', { name: 'Metrics' });
    await later(100);
    for (const f of Object.values(lists)) expect(f).not.toHaveBeenCalled();
    see('visible');
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(lists.names.mock.calls.filter((c) => c[1].only === undefined)).toHaveLength(2);
      expect(rows('metric')[0]).toBe('up, gauge, chosen');
    });
  });

  it.each([
    ['the left first', 5, 60],
    ['the right first', 60, 5],
  ])('two metrics whose labels come apart: %s', async (_name, left, right) => {
    const { api } = listApi({
      facets: async (t, a, s) => {
        await new Promise((r) => setTimeout(r, a.metric === 'up' ? left : right));
        return stubPromBrowse.facets(t, a, s);
      },
    });
    await openProm('up / payments_pool_waiting', { api });
    await waitFor(() => {
      const names = rows('label').join(' ');
      expect(names).toContain('instance');
      expect(names).toContain('state');
    });
    expect(screen.queryByText('Something went wrong')).toBeNull();
  });

  it('the stub answers about two metrics at different times, as a server does', async () => {
    vi.useFakeTimers();
    try {
      const ask = (metric: string) => ({ metric, matchers: [], fromMs: 0, toMs: 1 });
      const begun = performance.now();
      const all = Promise.all(
        ['up', 'payments_pool_waiting'].map(async (m) => {
          await stubPromBrowse.facets('demo', ask(m));
          return performance.now() - begun;
        }),
      );
      await vi.runAllTimersAsync();
      const [up = 0, waiting = 0] = await all;
      // Far enough apart that a page which waits for both is seen with one of them.
      expect(Math.abs(up - waiting)).toBeGreaterThanOrEqual(8);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a first read that is refused because the tenant is busy is sent again', async () => {
    let n = 0;
    const { api, lists } = listApi({
      names: (t, a, s) =>
        a.what === 'metrics' && ++n === 1
          ? Promise.reject(new ApiError('busy', 'busy'))
          : stubPromBrowse.names(t, a, s),
    });
    openExplore(url(), { api });
    await screen.findByRole('group', { name: 'Metrics' });
    await waitFor(
      () => {
        expect(rows('metric').length).toBeGreaterThan(5);
      },
      { timeout: 2_000 },
    );
    // What is known without a read may have shown before.
    const sent = () =>
      lists.names.mock.calls.filter((c) => c[1].what === 'metrics' && c[1].wait !== false);
    await waitFor(
      () => {
        expect(sent()).toHaveLength(2);
      },
      { timeout: 2_000 },
    );
  });

  it('a press waits for what it needs, and the next one takes its place', async () => {
    const waiting: (() => void)[] = [];
    const { api } = listApi({
      facets: async (t, a, s) => {
        if (a.metric === 'payments_pool_waiting')
          await new Promise<void>((r) => {
            waiting.push(r);
          });
        return stubPromBrowse.facets(t, a, s);
      },
    });
    const p = await openProm('http_requests_in_flight{service="checkout"}', { api });
    await row('value', /^service checkout, \d/);
    await press('metric', /^payments_pool_waiting, /);
    await waitFor(() => {
      expect(waiting).toHaveLength(1);
    });
    expect(p.text()).toBe('http_requests_in_flight{service="checkout"}');
    await press('metric', /^cache_hits_total, /);
    await waitText(p, 'rate(cache_hits_total{service="checkout"}[w])');
    for (const go of waiting) go();
    await later(30);
    expect(p.text()).toContain('cache_hits_total');
  });
});

describe('unit:prom-states', () => {
  const failing = () => Promise.reject(new ApiError('unavailable', 'down'));

  it('metrics that can’t be read are asked for again; functions work meanwhile', async () => {
    let isDown = true;
    const { api } = listApi({
      names: (t, a, s) => (isDown ? failing() : stubPromBrowse.names(t, a, s)),
    });
    openExplore(url(), { api });
    await screen.findByRole('group', { name: 'Metrics' });
    await waitFor(() => {
      expect(card('metric')).toHaveTextContent('The metrics couldn’t be read.');
    });
    expect(rows('function').length).toBeGreaterThan(5);
    isDown = false;
    fireEvent.click(within(card('metric')).getByRole('button', { name: 'Try again' }));
    await row('metric', /^http_requests_total, /);
  });

  it('labels take their time, and the metrics don’t wait for them', async () => {
    const { api } = listApi({
      names: (t, a, s) =>
        a.what === 'labels' ? new Promise(() => undefined) : stubPromBrowse.names(t, a, s),
    });
    await openProm(undefined, { api });
    expect(card('label')).toHaveTextContent('Reading the labels.');
    expect(rows('metric').length).toBeGreaterThan(5);
  });

  it('filters that only leave out: too broad to look up, and it says so', async () => {
    // As the server has it: an answer without a row, which says why.
    const { api } = listApi({
      names: async (t, a, s) => {
        const page = await stubPromBrowse.names(t, a, s);
        if (a.matchers.length === 0) return page;
        return { ...page, items: [], listed: 'some', reason: 'refused' };
      },
    });
    await openProm('{service!="checkout"}', { api });
    await waitFor(() => {
      expect(card('metric')).toHaveTextContent('Add one that says what you want.');
    });
    expect(card('label')).not.toHaveTextContent('couldn’t be read');
    // The metrics are all there, and Run doesn't claim a number.
    expect(rows('metric')).toContain('http_requests_total, counter');
    expect(runButton()).toBeInTheDocument();
  });

  it('labels and values of a metric that can’t be read; the query goes on', async () => {
    const { api } = listApi({ facets: failing });
    const p = await openProm('up', { api });
    for (const kind of ['label', 'value'] as const) await row(kind, 'Try again');
    await press('function', /^max, /);
    await waitText(p, 'max(up)');
  });

  it('a value that is gone stays ticked', async () => {
    await openProm('http_requests_in_flight{service="gone"}');
    expect(await row('value', /^service gone/)).toBeInTheDocument();
    expect(card('value').querySelector('[data-key="service=gone"]')).toContainElement(
      card('value').querySelector('[aria-selected="true"]'),
    );
  });

  it('no line is left: the filter that does it is named', async () => {
    const { api } = listApi();
    spyRange(api, [range([])]);
    await openProm('http_requests_in_flight{service="gone",job="shop"}', { api });
    act(() => {
      resizeAll(1000, 240);
    });
    expect(
      await screen.findByText(
        /^The filter on service leaves nothing: gone\. Take it out to see \d+ series\.$/,
      ),
    ).toBeInTheDocument();
  });

  /** A source that lists a part of its metrics, and finds these. */
  const cut =
    (
      found: (find: string) => readonly string[] | Promise<readonly string[]>,
    ): PromBrowseApi['names'] =>
    async (t, a, s) => {
      const page = await stubPromBrowse.names(t, a, s);
      if (a.what === 'labels' || a.only !== undefined) return page;
      if (a.find === undefined) return { ...page, listed: 'some', minFind: 3 };
      const entry = { uses: 0, checked: true, many: false };
      const items = (await found(a.find)).map((name) => ({ name, ...entry, type: typeOf(name) }));
      return { items, listed: 'all', minFind: 3, missing: [] };
    };
  const typeOf = (name: string): 'counter' | 'unknown' =>
    name.endsWith('_total') ? 'counter' : 'unknown';
  const finds = (lists: ReturnType<typeof listApi>['lists']) =>
    lists.names.mock.calls.flatMap((c) => (c[1].wait === false ? [] : (c[1].find ?? [])));

  it('a source with more metrics than are read is asked by what is typed', async () => {
    const { api, lists } = listApi({
      names: cut(() => ['far_away_total']),
    });
    const p = await openProm(undefined, { api });
    expect(card('metric')).toHaveTextContent('Type 3 letters to find others.');
    search('metric', 'far');
    await press('metric', 'far_away_total, counter');
    expect(finds(lists)).toEqual(['far']);
    await waitText(p, 'rate(far_away_total[w])');
  });

  const far = (names: (contains: string) => readonly string[], ms = 0) =>
    listApi({
      names: cut(async (find) => {
        await new Promise((r) => setTimeout(r, find === 'zebra' ? ms : 0));
        return names(find);
      }),
    });

  it('… and a new search doesn’t show what the last one found', async () => {
    const { api } = far((c) => (c === 'far' ? ['far_away_total'] : ['zebra_total']), 400);
    const p = await openProm(undefined, { api });
    search('metric', 'far');
    await row('metric', 'far_away_total, counter');
    search('metric', 'zebra');
    await later(REST_MS + 100);
    expect(rows('metric')).not.toContain('far_away_total, counter');
    expect(card('metric')).not.toHaveTextContent('No metric has');
    fireEvent.keyDown(field('metric'), {
      key: 'Enter',
    });
    await later(30);
    expect(p.text()).toBe('');
    await row('metric', 'zebra_total, counter');
  });

  it('… by one word, and what comes must have all of them', async () => {
    const { api, lists } = far(() => ['node_memory_far_free', 'node_memory_far_used']);
    await openProm(undefined, { api });
    search('metric', 'far memory free');
    await row('metric', 'node_memory_far_free, type not known');
    expect(finds(lists)).toEqual(['memory']);
    expect(rows('metric').join(' ')).not.toContain('node_memory_far_used');
  });

  it('the search over all lists asks for values whatever label is in hand', async () => {
    const { api } = listApi();
    await openProm('http_requests_total', { api });
    await press('label', /that this metric doesn’t have$/);
    await press('label', /^device/);
    fireEvent.change(screen.getByRole('textbox', { name: /at once$/ }), {
      target: { value: 'checkout' },
    });
    await row('value', /^service checkout/);
  });

  it('values without a label in hand that can’t be read are asked for again', async () => {
    for (const q of [undefined, 'up']) {
      let isDown = true;
      const { api } = listApi({
        names: (t, a, s) =>
          isDown && a.what === 'labels' && a.only !== undefined
            ? failing()
            : stubPromBrowse.names(t, a, s),
        facets: (t, a, s) =>
          isDown && a.label !== undefined ? failing() : stubPromBrowse.facets(t, a, s),
      });
      await openProm(q, { api });
      await waitFor(() => {
        expect(card('value')).toHaveTextContent('The values couldn’t be read.');
      });
      isDown = false;
      await press('value', 'Try again');
      await row('value', q === undefined ? /^cluster eu-1/ : /^job shop/);
      expect(card('value')).not.toHaveTextContent('couldn’t be read');
      cleanup();
    }
  });

  it('a step of a search that fails keeps what was found, and is asked for again by itself', async () => {
    let isDown = true;
    const { api, lists } = listApi({
      values: (t, a, s) =>
        isDown && a.after !== undefined ? failing() : stubPromBrowse.values(t, a, s),
    });
    await openProm(undefined, { api });
    search('value', 's');
    await waitFor(() => {
      expect(card('value')).toHaveTextContent('The values couldn’t be read.');
    });
    await row('value', /^cluster us-1/);
    isDown = false;
    lists.values.mockClear();
    await press('value', 'Try again');
    await waitFor(() => {
      expect(card('value')).not.toHaveTextContent('couldn’t be read');
    });
    expect(lists.values.mock.calls.map((c) => c[1].after)).toContain('6');
  });

  it('a part of the series: the numbers are at least so many', async () => {
    const { api } = listApi({
      facets: async (t, a, s) => ({ ...(await stubPromBrowse.facets(t, a, s)), complete: false }),
    });
    await openProm('up', { api });
    await waitFor(() => {
      expect(card('value')).toHaveTextContent('Only a part of the series was read');
    });
  });
});

describe('unit:prom-page-keys', () => {
  const at = () => document.activeElement?.closest<HTMLElement>('[data-key]')?.dataset['key'];
  const key = (k: string) => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key: k });
  };

  it('the first task by keys alone', async () => {
    const p = await openProm();
    await waitFor(() => {
      expect(rows('label').length).toBeGreaterThan(3);
    });
    key('/');
    expect(screen.getByRole('textbox', { name: /at once$/ })).toHaveFocus();
    key('ArrowDown');
    expect(at()).toBe('http_requests_total');
    key('ArrowDown');
    key('ArrowDown');
    expect(at()).toBe('http_requests_in_flight');
    key(' ');
    await waitText(p, 'http_requests_in_flight');
    // It moved to the top, and the focus with it.
    await waitFor(() => {
      expect(document.activeElement).toHaveAccessibleName('http_requests_in_flight, gauge, chosen');
    });
    await row('label', /^service, \d/);
    key('ArrowRight');
    expect(document.activeElement?.closest('[data-tray]')).toBe(card('label'));
    for (let i = 0; i < 9 && at() !== 'service'; i++) key('ArrowDown');
    key(' ');
    await waitText(p, 'avg by (service) (http_requests_in_flight)');
    await waitFor(() => {
      expect(at()).toBe('service');
    });
    key('Delete');
    await waitText(p, 'http_requests_in_flight');
    key('ArrowLeft');
    expect(at()).toBe('http_requests_in_flight');
    key('Delete');
    await waitText(p, '');
  });

  it('into a list a second time, at the row it was left at', async () => {
    await openProm();
    for (let i = 0; i < 2; i++) {
      field('metric').focus();
      key('ArrowDown');
      expect(at()).toBe('http_requests_total');
    }
  });

  it('a list has one stop, and says what it is', async () => {
    await openProm('http_requests_in_flight{service="checkout"}');
    await row('value', /^service checkout, \d/);
    for (const kind of ['metric', 'label', 'value', 'function'] as const) {
      const grid = within(card(kind)).getByRole('grid');
      expect(grid.querySelectorAll('[data-main][tabindex="0"]')).toHaveLength(1);
      expect(Number(grid.getAttribute('aria-rowcount'))).toBeGreaterThan(1);
    }
    expect(card('value').querySelector('[aria-selected="true"]')).not.toBeNull();
  });

  it('a list of a thousand draws those in sight', async () => {
    await openProm();
    const grid = within(card('metric')).getByRole('grid');
    expect(Number(grid.getAttribute('aria-rowcount'))).toBeGreaterThan(1_000);
    expect(grid.querySelectorAll('[role="row"]').length).toBeLessThan(40);
    (await row('metric', /^http_requests_total, /)).focus();
    key('End');
    const first = at();
    expect(first).toMatch(/^batch_task_/);
    // It is the end of what is listed, and brings the next hundred.
    await waitFor(() => {
      key('End');
      expect(at()).not.toBe(first);
    });
  });
});
