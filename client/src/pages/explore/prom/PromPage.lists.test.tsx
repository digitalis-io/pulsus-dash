// unit:prom-page-sync, unit:prom-page-hand, unit:prom-lists: the four lists beside each other, over the stub's two sources,
// which have no label in common (SRF-082, T09-020, T09-021).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
import {
  bodyRows,
  cell,
  lastSpec,
  range,
  runKey,
  ser,
  setDraft,
  spyRange,
  S1,
} from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import {
  card,
  type Card,
  keys,
  listApi,
  openProm,
  press,
  row,
  rows,
  said,
  search,
  steps,
  waitText,
} from '../../../test/promPageKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
});

/** All orders of a list. */
const orders = <T,>(all: readonly T[]): readonly (readonly T[])[] =>
  all.length < 2
    ? [all]
    : all.flatMap((x, i) => orders(all.filter((_, k) => k !== i)).map((rest) => [x, ...rest]));

const CHOICES = [
  {
    tenant: 'demo',
    metric: 'http_requests_in_flight',
    label: 'service',
    value: 'checkout',
    by: 'namespace',
    text: 'max by (namespace) (http_requests_in_flight{service="checkout"})',
  },
  {
    tenant: 'sandbox',
    metric: 'paint_level_ratio',
    label: 'hall',
    value: 'north',
    by: 'alloy',
    text: 'max by (alloy) (paint_level_ratio{hall="north"})',
  },
] as const;

describe('unit:prom-page-sync', () => {
  it.each(CHOICES)(
    'any order gives one query: $tenant',
    async (c) => {
      const steps = {
        metric: () => press('metric', new RegExp(`^${c.metric}, `)),
        value: async () => {
          await press('label', new RegExp(`^${c.label},`));
          await press('value', new RegExp(`^${c.label} ${c.value}`));
        },
        group: () => press('label', `Group by ${c.by}`),
        function: () => press('function', /^max, /),
      };
      for (const order of orders(Object.keys(steps) as (keyof typeof steps)[])) {
        const p = await openProm(undefined, { tenant: c.tenant });
        for (const name of order) {
          const before = p.text();
          await steps[name]();
          await waitFor(() => {
            expect(p.text(), order.join(' ')).not.toBe(before);
          });
        }
        expect(p.text(), order.join(' ')).toBe(c.text);
        cleanup();
      }
    },
    60_000,
  );

  it('the lists follow the typed text, nothing runs; a press edits that text and runs it', async () => {
    const { api } = listApi();
    const calls = spyRange(api, [S1]);
    const p = await openProm('up', { api });
    act(() => {
      resizeAll(1000, 240);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    setDraft('http_requests_in_flight # mine');
    await waitFor(() => {
      expect(rows('metric')[0]).toBe('http_requests_in_flight, gauge, chosen');
    });
    // What is written isn't what shows: Run is blue.
    expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled();
    expect(p.text()).toBe('up');
    await press('function', /^max, /);
    await waitText(p, 'max(http_requests_in_flight) # mine');
    await waitFor(() => {
      expect(calls.at(-1)?.req.query).toBe('max(http_requests_in_flight) # mine');
    });
    expect(calls).toHaveLength(2);
    // One step back takes one press back, to what was typed; the next one that too.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitText(p, 'http_requests_in_flight # mine');
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitText(p, 'up');
    // And the browser's Back.
    await act(async () => {
      await p.router.navigate(-1);
    });
    await waitText(p, 'http_requests_in_flight # mine');
  });

  it('a text that isn’t finished: no press, the text stays, and the bracket is closed for the asking', async () => {
    const p = await openProm();
    setDraft('sum(up');
    await press('function', /^max, /);
    expect(said()).toBe('The query isn’t finished. Complete its text first.');
    expect(p.text()).toBe('');
    fireEvent.click(await screen.findByRole('button', { name: 'Close the bracket' }));
    await waitText(p, 'sum(up)');
  });

  it('a query without a metric doesn’t run by itself, and one of everything never', async () => {
    const { api } = listApi();
    const calls = spyRange(api, [S1]);
    const p = await openProm(undefined, { api });
    await press('function', /^rate, /);
    await waitText(p, 'rate({}[w])');
    // Only what goes up has a rate.
    await waitFor(() => {
      expect(rows('metric').some((r) => r.endsWith(' gauge'))).toBe(false);
    });
    expect(document.querySelector('[data-prom-result]')).toBeNull();
    runKey();
    expect(await screen.findByRole('alert')).toHaveTextContent('would read everything');
    await press('label', /^service,/);
    await press('value', /^service checkout/);
    await waitText(p, 'rate({service="checkout"}[w])');
    expect(calls).toHaveLength(0);
    // Asked for, it runs.
    fireEvent.click(await screen.findByRole('button', { name: /^Run on \d+ metrics$/ }));
    await waitFor(() => {
      expect(document.querySelector('[data-prom-result]')).not.toBeNull();
    });
    act(() => {
      resizeAll(1000, 240);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
  });

  it('two presses in a row: the second builds on the first, and what it says stays', async () => {
    const p = await openProm('sum by (route) (rate(http_requests_total[5m]))');
    await row('function', /^max, /);
    // What the second needs has been read before.
    await press('metric', /^http_requests_in_flight, /);
    await waitFor(() => {
      expect(said()).toContain('no longer grouped by route');
    });
    fireEvent.click(
      within(document.querySelector<HTMLElement>('[data-prom-notice]') as HTMLElement).getByRole(
        'button',
      ),
    );
    await waitText(p, 'sum by (route) (rate(http_requests_total[5m]))');
    await row('metric', /^http_requests_in_flight, /);
    fireEvent.click(within(card('function')).getByRole('button', { name: /^max, / }));
    fireEvent.click(
      within(card('metric')).getByRole('button', { name: /^http_requests_in_flight, / }),
    );
    await waitText(p, 'max(http_requests_in_flight)');
    expect(said()).toContain('no longer grouped by route');
  });

  it('Clear begins anew: nothing is in hand', async () => {
    const p = await openProm('http_requests_in_flight{service="checkout"}');
    await waitFor(() => {
      expect(card('value')).toHaveTextContent(/^Valuesof service/);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitText(p, '');
    await waitFor(() => {
      expect(card('value')).toHaveTextContent(/^Valuesof any label/);
    });
    expect(await screen.findByText(/^Start anywhere/)).toBeInTheDocument();
  });
});

describe('unit:prom-page-hand', () => {
  it('a piece nobody has a name for stays, and what is inside it can be changed', async () => {
    const q = 'max_over_time(up[$w])';
    const p = await openProm(q);
    expect(within(steps()).getByRole('button', { name: 'Change in the text' })).toBeVisible();
    expect(p.text()).toBe(q);
    cleanup();
    const inside = await openProm(
      'label_replace((http_requests_in_flight), "x", "$1", "job", "(.*)")',
    );
    await press('label', /^service,/);
    await press('value', /^service checkout/);
    await waitText(
      inside,
      'label_replace((http_requests_in_flight{service="checkout"}), "x", "$1", "job", "(.*)")',
    );
  });

  it('why a press can’t be done is said, and nothing changes', async () => {
    const q =
      'label_replace(http_requests_in_flight{service="checkout"}, "service", "$1", "job", "(.*)")';
    const p = await openProm(q);
    await press('value', /^service checkout/);
    await waitFor(() => {
      expect(said()).toBe('This part is written by hand. Change it in the text.');
    });
    expect(p.text()).toBe(q);
  });

  it('what else a press did is said, with a way back', async () => {
    const q = 'sum by (route) (rate(http_requests_total[5m]))';
    const p = await openProm(q);
    await press('metric', /^http_requests_in_flight, /);
    await waitFor(() => {
      expect(p.text()).not.toContain('route');
    });
    expect(said()).toContain('It is no longer grouped by route.');
    expect(said()).toContain('rate went: it doesn’t fit here.');
    fireEvent.click(
      within(document.querySelector<HTMLElement>('[data-prom-notice]') as HTMLElement).getByRole(
        'button',
        { name: 'Undo' },
      ),
    );
    await waitText(p, q);
    expect(said()).toBe('');
  });
});

describe('unit:prom-lists', () => {
  it('metrics: the most used first, a histogram as one row, its parts when they are looked for', async () => {
    await openProm();
    expect(rows('metric').slice(0, 2)).toEqual([
      'http_requests_total, counter',
      'http_request_duration_seconds, histogram',
    ]);
    search('metric', 'duration bucket');
    expect(rows('metric')).toEqual(['http_request_duration_seconds_bucket, histogram']);
    search('metric', 'latency');
    expect(rows('metric')[0]).toBe('http_request_duration_seconds, histogram');
    search('metric', 'nothing like this');
    // That is only said once the source has looked.
    await waitFor(() => {
      expect(card('metric')).toHaveTextContent('No metric has “nothing like this” in its name.');
    });
  });

  it('the chosen metric is on top with what is known of it, then its family', async () => {
    await openProm('http_requests_total');
    expect(rows('metric')[0]).toBe('http_requests_total, counter, chosen');
    await screen.findByText(/ · 320 series/);
    expect(card('metric')).toHaveTextContent('Counter · 320 series · Total HTTP requests.');
    // The others stand aside, a press away.
    expect(rows('metric')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Same family and other metrics' }));
    expect(keys('metric')[1]).toBe('http_requests_in_flight');
    expect(card('metric')).toHaveTextContent('Same family');
  });

  it('labels: before a metric by their use; of a metric those with one value last', async () => {
    await openProm();
    await waitFor(() => {
      expect(keys('label').slice(0, 4)).toEqual(['cluster', 'namespace', 'pod', 'service']);
    });
    cleanup();
    await openProm('http_requests_total');
    await waitFor(() => {
      expect(keys('label')[0]).toBe('service');
    });
    const names = rows('label').filter((r) => / values?$/.test(r));
    const single = names.map((r) => r.endsWith(' 1 value'));
    expect(single).toContain(true);
    expect(single).toEqual(single.toSorted((a, b) => Number(a) - Number(b)));
  });

  it('a label that the metric doesn’t have leads to those that do', async () => {
    const p = await openProm('http_requests_total');
    await press('label', /that this metric doesn’t have$/);
    await press('label', /^device/);
    expect(card('value')).toHaveTextContent('http_requests_total doesn’t have device.');
    await press('value', 'Show the metrics that have it');
    await waitText(p, '{device!=""}');
    await waitFor(() => {
      expect(rows('metric')).not.toContain('up, gauge');
    });
    expect(rows('metric')).toContain('node_disk_io_time_seconds_total, counter');
  });

  it('values: ticked on top with their series, a second tick, and Not', async () => {
    const p = await openProm('http_requests_in_flight');
    await press('label', /^service,/);
    await press('value', /^service checkout, /);
    await waitText(p, 'http_requests_in_flight{service="checkout"}');
    await press('value', /^service cart, /);
    await waitText(p, 'http_requests_in_flight{service=~"checkout|cart"}');
    await waitFor(() => {
      expect(keys('value').slice(0, 2)).toEqual(['service=checkout', 'service=cart']);
    });
    await press('value', 'Not search');
    await waitText(p, 'http_requests_in_flight{service!="search"}');
    await waitFor(() => {
      expect(said()).toContain('What was asked of service before went.');
    });
    await press('value', 'Is there');
    await waitText(p, 'http_requests_in_flight{service!="search",service!=""}');
    await waitFor(() => {
      const there = within(card('value')).getByRole('button', { name: 'Is there' });
      expect(there).toHaveAttribute('aria-pressed', 'true');
    });
  });

  it('any value of any label is found by a part of it, step by step', async () => {
    const { api, lists } = listApi();
    const p = await openProm(undefined, { api });
    search('value', 'node-3');
    await press('value', /^node node-3/);
    await waitText(p, '{node="node-3"}');
    const steps = lists.values.mock.calls.filter((c) => c[1].find === 'node-3');
    expect(steps.slice(0, 2).map((c) => c[1].after)).toEqual([undefined, '6']);
  });

  it('functions that don’t fit are dim and say why, behind those that do', async () => {
    await openProm('http_requests_in_flight');
    await waitFor(() => {
      expect(rows('function')[0]).toMatch(/^sum,/);
    });
    search('function', 'rate');
    expect(rows('function')).toContain('rate, needs a counter, this is a gauge');
    search('function', 'yesterday');
    expect(rows('function')).toEqual([
      'offset, as it was earlier',
      '/ offset, change since then in %',
      'earlier, yesterday, or another time, beside it',
    ]);
  });

  it('a function goes on and off, a limit begins at the last value', async () => {
    const { api } = listApi();
    spyRange(api, [S1]);
    const p = await openProm('up', { api });
    act(() => {
      resizeAll(1000, 240);
    });
    await screen.findByRole('table');
    search('function', 'only above');
    await press('function', /^>, only above/);
    await waitText(p, 'up > 2');
    // The list has closed, and its search is empty.
    search('function', 'only above');
    await press('function', /^>, only above/);
    await waitText(p, 'up');
  });

  it('grouping by a label that only the lending side of a join has brings it over', async () => {
    const q = 'cache_hits_total * on (service) group_left () max by (service) (app_build_info)';
    const p = await openProm(q);
    await press('label', 'Group by version');
    await waitText(
      p,
      'sum by (version) (cache_hits_total * on (service) group_left (version) max by (service, version) (app_build_info))',
    );
  });

  it('… but not when a series would get two values of it, and it says so', async () => {
    const { api } = listApi({
      pairing: async (...a) => ({ ...(await stubPromBrowse.pairing(...a)), brings: [] }),
    });
    const q = 'cache_hits_total * on (service) group_left () max by (service) (app_build_info)';
    const p = await openProm(q, { api });
    await press('label', 'Group by version');
    await waitFor(() => {
      expect(said()).toBe('Some series would get several values of this label.');
    });
    expect(p.text()).toBe(q);
  });

  /** What the head of a list says beside its title. */
  const head = (kind: Card) =>
    card(kind).querySelector('h3')?.nextElementSibling?.textContent ?? '';

  it('each head says by how much its list is narrowed, and what the values are of', async () => {
    await openProm();
    await waitFor(() => {
      expect([head('label'), head('value')]).toEqual(['14', 'of any label']);
    });
    cleanup();
    await openProm('kube_pod_info');
    await waitFor(() => {
      expect([head('label'), head('value')]).toEqual(['4 of 14', 'in kube_pod_info']);
    });
    cleanup();
    await openProm('kube_pod_info / up');
    await waitFor(() => {
      expect([head('label'), head('value')]).toEqual(['6 of 14', 'in 2 metrics']);
    });
    cleanup();
    await openProm('{service="checkout"}');
    await waitFor(() => {
      expect(head('metric')).toBe('14 of 1,224');
      expect(head('label')).toBe('9 of 14');
    });
    // A label in hand, here what the query filters by: the title stays, and what stands beside it can be taken back.
    expect(head('value')).toBe('of service');
    expect(screen.getByRole('region', { name: 'Values of service' })).toBe(card('value'));
    expect(card('value').querySelector('h3')).toHaveTextContent('Values');
    fireEvent.click(within(card('value')).getByRole('button', { name: 'Values of every label' }));
    await waitFor(() => {
      expect(head('value')).toBe('in 14 metrics');
    });
  });

  it('a label opens when it is pressed or the query filters by it, and never of itself', async () => {
    const p = await openProm('sum by (route) (rate(http_requests_total[5m]))');
    await waitFor(() => {
      expect(head('value')).toMatch(/^in http/);
    });
    await press('label', /^Group by method/);
    await waitFor(() => {
      expect(p.text()).toContain('method');
    });
    expect(head('value')).toMatch(/^in http/);
    await press('metric', /^http_requests_in_flight, /);
    await waitFor(() => {
      expect(head('value')).toMatch(/^in http/);
    });
    await press('label', /^service,/);
    expect(head('value')).toBe('of service');
  });

  it('a total that nobody knows isn’t made up', async () => {
    const { api } = listApi({
      names: async (...a) => {
        const page = await stubPromBrowse.names(...a);
        if (a[1].what !== 'labels') return page;
        delete (page as { total?: unknown }).total;
        return { ...page, listed: 'some', reason: 'many' };
      },
    });
    await openProm('kube_pod_info', { api });
    await waitFor(() => {
      expect(head('label')).toBe('4');
    });
  });

  it('the type of a metric shows at once on pointing at its icon', async () => {
    await openProm();
    const icon = card('metric').querySelector('[data-type="histogram"]');
    fireEvent.pointerOver(icon as Element, { pointerType: 'mouse' });
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      'HistogramCounts in buckets. Use it for percentiles.',
    );
    fireEvent.pointerOver(card('label'), { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('the tiles are the metrics that fit', async () => {
    const p = await openProm('{device="sda"}');
    const tiles = (await screen.findByText('1 metric')).closest('section');
    const name = 'node_disk_io_time_seconds_total, counter';
    fireEvent.click(within(tiles as HTMLElement).getByRole('button', { name }));
    await waitText(p, 'sum(rate(node_disk_io_time_seconds_total{device="sda"}[w]))');
  });

  it('once a draft names a metric, the tiles and their number stay as they were', async () => {
    await openProm('{service="checkout"}');
    const tiles = (await screen.findByText('14 metrics')).closest('section') as HTMLElement;
    const names = () =>
      within(tiles)
        .getAllByRole('button')
        .map((b) => b.ariaLabel);
    const before = names();
    await screen.findByRole('textbox', { name: 'PromQL query' });
    setDraft('kube_pod_info{device="sda"}');
    await waitFor(() => {
      expect(head('metric')).toBe('1 of 1,224');
    });
    expect(within(tiles).getByText('14 metrics')).toBeVisible();
    expect(names()).toEqual(before);
  });

  it('two sides: a side can be chosen, and what one side lacks is said before the press', async () => {
    const q = 'http_requests_in_flight / gateway_client_requests_total';
    const p = await openProm(q);
    await press('label', /^service,/);
    fireEvent.click(await screen.findByRole('radio', { name: /^2: / }));
    await waitFor(() => {
      expect(rows('label')).toContain('code, 4 values');
    });
    await press('label', /^code,/);
    await press('value', /^code 500/);
    await waitText(p, 'http_requests_in_flight / gateway_client_requests_total{code="500"}');
  });
});

describe('unit:prom-page-result', () => {
  const three = range([
    ser(1, { pod: 'a' }, [9 * 2 ** 20, 2 ** 20]),
    ser(2, { pod: 'b' }, [2 ** 20, 128 * 2 ** 20]),
    ser(3, { pod: 'c' }, [3 * 2 ** 20, 64 * 2 ** 20]),
  ]);
  const names = () => bodyRows().map((_, i) => cell(i, 0));

  it('the table has the highest now on top, and a click on a head sorts by that', async () => {
    const { api } = listApi();
    spyRange(api, [three]);
    await openProm('go_goroutines', { api });
    act(() => {
      resizeAll(1000, 240);
    });
    const table = await screen.findByRole('table');
    expect(names()).toEqual(['b', 'c', 'a']);
    const head = (name: string) => within(table).getByRole('columnheader', { name });
    expect(head('Now')).toHaveAttribute('aria-sort', 'descending');
    fireEvent.click(within(head('Now')).getByRole('button'));
    expect(names()).toEqual(['a', 'c', 'b']);
    fireEvent.click(within(head('Highest')).getByRole('button'));
    expect(names()).toEqual(['b', 'c', 'a']);
    fireEvent.click(within(head('Labels')).getByRole('button'));
    expect(names()).toEqual(['a', 'b', 'c']);
  });

  it.each([
    ['container_memory_working_set_bytes', '128 MiB', { kind: 'bytes' }],
    [
      'rate(container_network_receive_bytes_total[5m])',
      '128 MiB/s',
      { kind: 'bytes', perSecond: true },
    ],
  ])('numbers have the unit of the metric: %s', async (q, want, unit) => {
    const { api } = listApi();
    spyRange(api, [three]);
    const { engine } = await openProm(q, { api });
    act(() => {
      resizeAll(1000, 240);
    });
    await screen.findByRole('table');
    expect(cell(0, 1)).toBe(want);
    // The axis and the tooltip are drawn in the unit of the spec.
    await waitFor(() => {
      expect(lastSpec(engine)?.unit).toEqual(unit);
    });
  });
});
