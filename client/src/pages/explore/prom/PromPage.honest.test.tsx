// unit:prom-lists-honest: what the lists say while the source is late, refuses or fails, and what Enter takes (SRF-091).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListedName, ListPage, NamesRequest } from '../../../api/lists';
import type { PromBrowseApi } from '../../../api/promBrowse';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
import { ApiError } from '../../../api/types';
import { REST_MS } from '../../../explore/lists/rest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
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
beforeEach(() => {
  installResizeObserver();
});
afterEach(cleanup);

const entry = (name: string, more: Partial<ListedName> = {}): ListedName => ({
  ...{ name, uses: 0, checked: true, many: false },
  ...more,
});
const page = (items: readonly ListedName[], more: Partial<ListPage<ListedName>> = {}) => ({
  ...{ items, listed: 'all' as const, minFind: 1 as const, missing: [] },
  ...more,
});
const down = () => Promise.reject(new ApiError('unavailable', 'x'));
const never = () => new Promise<never>(() => undefined);
const enter = (kind: 'metric' | 'label' | 'value') => {
  fireEvent.keyDown(field(kind), { key: 'Enter' });
};
/** The stub, but `own` for some requests. */
const withNames = (own: (a: NamesRequest) => Promise<ListPage<ListedName>> | null) =>
  listApi({ names: (t, a, s) => own(a) ?? stubPromBrowse.names(t, a, s) });
const isPlain = (a: NamesRequest) => a.only === undefined && a.find === undefined;

describe('unit:prom-lists-honest metrics', () => {
  it('Enter takes the first row as it stands, not one that nobody has looked up', async () => {
    const { api } = withNames((a) =>
      a.what === 'metrics' && a.only === undefined
        ? Promise.resolve(page([entry('foo_board', { checked: false }), entry('foo_real')]))
        : null,
    );
    const p = await openProm(undefined, { api });
    search('metric', 'foo');
    await waitFor(() => {
      expect(rows('metric')[0]).toMatch(/^foo_real/);
    });
    enter('metric');
    await waitText(p, 'foo_real');
  });

  it('a counter whose lookup was late gets its rate once the source is well', async () => {
    let isLate = true;
    const { api } = withNames((a) =>
      a.what !== 'metrics' || a.only?.includes('jobs_done') !== true
        ? null
        : Promise.resolve(
            isLate
              ? page([], { listed: 'some', reason: 'slow' })
              : page([entry('jobs_done', { type: 'counter' })]),
          ),
    );
    const p = await openProm('jobs_done{x="1"}', { api });
    await later(50);
    isLate = false;
    await press('function', /^sum, /);
    await waitText(p, 'sum(rate(jobs_done{x="1"}[w]))');
  });

  it('types that couldn’t be read are said as that, not as lost filters', async () => {
    const { api } = withNames((a) =>
      a.what === 'metrics' && a.types !== undefined
        ? Promise.resolve(page([], { listed: 'some', reason: 'slow', missing: ['types'] }))
        : null,
    );
    await openProm('rate({service="checkout"}[5m])', { api });
    await waitFor(() => {
      expect(card('metric')).toHaveTextContent('Types couldn’t be read.');
    });
    expect(card('metric')).not.toHaveTextContent('The filters couldn’t be looked up');
  });

  it('those from before say that others are read', async () => {
    const { api } = withNames((a) =>
      a.what === 'metrics' && a.only === undefined && a.matchers.length > 0 ? never() : null,
    );
    await openProm(undefined, { api });
    await press('label', /^service,/);
    await press('value', /^service checkout/);
    await waitFor(
      () => {
        expect(card('metric')).toHaveTextContent('Still reading.');
      },
      { timeout: 2_000 },
    );
  });
});

describe('unit:prom-lists-honest the metrics with the words', () => {
  it('Enter takes the one that is there, though it doesn’t fit the filter', async () => {
    const p = await openProm('{device="sda"}');
    await row('metric', /^node_disk/);
    search('metric', 'http_requests_in_flight');
    await row('metric', /without these$/);
    enter('metric');
    await waitText(p, 'http_requests_in_flight');
  });

  it('types that couldn’t be read: Try again asks for the list and for the search', async () => {
    let isDown = true;
    const { api } = withNames((a) =>
      isDown && a.what === 'metrics' && a.types !== undefined
        ? Promise.resolve(page([], { listed: 'some', reason: 'slow', missing: ['types'] }))
        : null,
    );
    await openProm('rate({service="checkout"}[5m])', { api });
    await row('metric', 'Try again');
    search('metric', 'http');
    await later(REST_MS + 100);
    isDown = false;
    await press('metric', 'Try again');
    await waitFor(() => {
      expect(card('metric')).not.toHaveTextContent('Types couldn’t be read.');
    });
    search('metric', '');
    await later(50);
    expect(card('metric')).not.toHaveTextContent('Types couldn’t be read.');
  });
});

describe('unit:prom-lists-honest labels', () => {
  it('a further page that fails leaves those that stand there', async () => {
    const { api } = withNames((a) =>
      a.what !== 'labels' || !isPlain(a)
        ? null
        : a.after !== undefined
          ? down()
          : Promise.resolve(
              page(
                Array.from({ length: 5 }, (_, i) => entry(`label_${String(i)}`)),
                { next: 'n', total: { n: 557, is: 'exact' } },
              ),
            ),
    );
    await openProm(undefined, { api });
    await waitFor(() => {
      expect(card('label')).toHaveTextContent('The next ones couldn’t be read.');
    });
    expect(rows('label').join()).toContain('label_0');
    expect(card('label')).not.toHaveTextContent('The labels couldn’t be read.');
    expect(card('value')).not.toHaveTextContent('The values couldn’t be read.');
  });

  it('under filters that are too broad all labels are searched, and it says so', async () => {
    const { api } = withNames((a) =>
      a.what === 'labels' && a.matchers.length > 0
        ? Promise.reject(new ApiError('tooBroad', 'x'))
        : null,
    );
    await openProm('{service!="checkout"}', { api });
    await row('label', /^namespace/);
    expect(card('label')).toHaveTextContent('The filters couldn’t be looked up');
    search('label', 'namesp');
    await later(REST_MS + 100);
    expect(rows('label').join()).toContain('namespace');
    expect(card('label')).not.toHaveTextContent('No label by that name');
  });

  it('Enter takes a label of the metric at once, whatever is read of the others', async () => {
    const { api } = withNames((a) =>
      a.what !== 'labels' || a.only !== undefined
        ? null
        : a.find !== undefined || a.after !== undefined
          ? never()
          : Promise.resolve(page([entry('other')], { next: 'n' })),
    );
    await openProm('http_requests_in_flight', { api });
    await row('label', /^service/);
    search('label', 'servi');
    enter('label');
    await waitFor(() => {
      expect(card('value')).toHaveAccessibleName('Values of service');
    });
  });
});

describe('unit:prom-lists-honest values', () => {
  const values = (
    own: (a: Parameters<PromBrowseApi['values']>[1]) => ReturnType<PromBrowseApi['values']> | null,
  ) => listApi({ values: (t, a, s) => own(a) ?? stubPromBrowse.values(t, a, s) });

  it('of a label with very many: while the source looks there are grey rows, and a word', async () => {
    const { api } = values((a) =>
      a.of === undefined
        ? null
        : a.find !== undefined
          ? never()
          : Promise.resolve({
              ...{ items: [{ value: 'u-1', uses: 0, checked: true }], listed: 'some' },
              ...{ reason: 'many', minFind: 3, missing: [] },
            }),
    );
    await openProm(undefined, { api });
    await press('label', /^service,/);
    await row('value', /^service u-1/);
    search('value', 'zebra');
    await waitFor(
      () => {
        expect(card('value').querySelector('[data-waiting]')).not.toBeNull();
        expect(card('value')).toHaveTextContent('Still reading.');
      },
      { timeout: 2_000 },
    );
  });

  it.each([
    ['refused', 'Too much for the source.'],
    ['many', 'Over 1,000 values.'],
    ['reading', 'Still reading.'],
  ] as const)('a search in all labels that ends %s says so', async (reason, want) => {
    const { api } = values((a) =>
      a.of !== undefined
        ? null
        : Promise.resolve({
            ...{ items: [{ label: 'x', value: 'zebra', uses: 0, checked: true }], listed: 'some' },
            ...{ reason, minFind: 1, missing: [] },
          }),
    );
    await openProm(undefined, { api });
    search('value', 'zebra');
    await waitFor(
      () => {
        expect(card('value')).toHaveTextContent(want);
      },
      { timeout: 2_000 },
    );
  });
});

describe('unit:prom-lists-honest a label of another metric', () => {
  it('is offered behind a page of histograms, which can lend none', async () => {
    const { api } = withNames((a) => {
      if (a.what !== 'metrics' || a.only !== undefined || a.types !== undefined) return null;
      const all = Array.from({ length: 100 }, (_, i) =>
        entry(`x${String(i)}_seconds`, { type: 'histogram' }),
      );
      return Promise.resolve(
        a.after === undefined ? page(all, { next: 'n' }) : page([entry('plain_seconds_total')]),
      );
    });
    await openProm('up', { api });
    search('function', 'another metric');
    await press('function', /^group_left, /);
    const find = await within(await screen.findByRole('dialog')).findByRole('searchbox');
    fireEvent.change(find, { target: { value: 'seconds' } });
    expect(
      await screen.findByRole('option', { name: /plain_seconds_total/ }, { timeout: 2_000 }),
    ).toBeInTheDocument();
  });
});

describe('unit:prom-lists-honest the pickers of labels', () => {
  it('without a metric they search all labels, also those that no list has shown', async () => {
    const { api } = withNames((a) =>
      a.what !== 'labels' || a.only !== undefined
        ? null
        : Promise.resolve(
            a.find === undefined
              ? page(
                  Array.from({ length: 10 }, (_, i) => entry(`label_${String(i)}`)),
                  { next: 'n', total: { n: 557, is: 'exact' } },
                )
              : page([entry('zone_far')]),
          ),
    );
    await openProm('sum by (label_1) ({x="1"})', { api });
    fireEvent.click(await screen.findByRole('button', { name: /^Labels of sum/ }));
    const find = await within(await screen.findByRole('dialog')).findByRole('searchbox');
    fireEvent.change(find, { target: { value: 'zone' } });
    expect(
      await screen.findByRole('option', { name: 'zone_far' }, { timeout: 2_000 }),
    ).toBeInTheDocument();
  });
});

describe('unit:prom-lists-honest a search in all labels', () => {
  const step = (
    items: readonly string[],
    more: Partial<Awaited<ReturnType<PromBrowseApi['values']>>>,
  ) => ({
    items: items.map((value) => ({ label: 'job', value, uses: 0, checked: true })),
    ...{ listed: 'some' as const, minFind: 1 as const, missing: [] },
    ...more,
  });
  /** Steps of a search, each answered by `at`. */
  const steps = (at: (n: number) => ReturnType<typeof step>, ms = 0) => {
    const { api, lists } = listApi({
      values: async (t, a, s) => {
        if (a.of !== undefined || a.find === undefined) return stubPromBrowse.values(t, a, s);
        await new Promise((r) => setTimeout(r, ms));
        return at(Number(a.after ?? 0));
      },
    });
    const reads = () => lists.values.mock.calls.filter((c) => c[1].of === undefined).length;
    return { api, reads };
  };

  it('goes on by itself, and shows what it finds as it comes', async () => {
    const { api, reads } = steps(
      (n) =>
        n === 1
          ? step(['api'], { next: '2' })
          : step([], n === 3 ? { listed: 'all' } : { next: String(n + 1) }),
      150,
    );
    await openProm(undefined, { api });
    search('value', 'api');
    await row('value', /^job api/);
    expect(card('value').querySelector('[data-waiting]')).not.toBeNull();
    expect(card('value')).not.toHaveTextContent('Look further');
    await waitFor(() => {
      expect(card('value').querySelector('[data-waiting]')).toBeNull();
    });
    expect(reads()).toBe(4);
    expect(card('value')).not.toHaveTextContent('Not all labels have been looked in.');
  });

  it('five steps at most, then on a press five further; “no value” only at the end', async () => {
    const { api, reads } = steps((n) =>
      step([], n === 7 ? { listed: 'all' } : { next: String(n + 1) }),
    );
    await openProm(undefined, { api });
    search('value', 'api');
    await row('value', 'Look further');
    expect(reads()).toBe(5);
    expect(card('value')).toHaveTextContent('Not all labels have been looked in.');
    expect(card('value')).not.toHaveTextContent('No value has');
    await press('value', 'Look further');
    await waitFor(() => {
      expect(card('value')).toHaveTextContent('No value has “api” in it.');
    });
    expect(reads()).toBe(8);
  });

  it('stops once a card is full of hits, and when it takes its time', async () => {
    const full = steps((n) =>
      step(
        Array.from({ length: 30 }, (_, i) => `api-${String(n)}-${String(i)}`),
        { next: String(n + 1) },
      ),
    );
    await openProm(undefined, { api: full.api });
    search('value', 'api');
    await row('value', /^job api-0-0/);
    await later(200);
    expect(full.reads()).toBe(1);
  });
});

describe('unit:prom-lists-honest Enter in all labels', () => {
  it('waits for the answer, and another press ends it', async () => {
    const p = await openProm();
    search('value', 'eu-1');
    enter('value');
    await waitText(p, '{cluster="eu-1"}');
    cleanup();
    const other = await openProm();
    search('value', 'eu-1');
    enter('value');
    await press('function', /^max, /);
    await later(REST_MS + 200);
    expect(other.text()).not.toContain('eu-1');
  });
});

describe('unit:prom-lists-honest the second of two metrics', () => {
  it('is found by two words, also far down; histograms lend nothing by their bare name', async () => {
    const { api } = withNames((a) => {
      if (a.what !== 'metrics' || a.find !== 'seconds') return null;
      const all = Array.from({ length: 150 }, (_, i) => entry(`x${String(i)}_seconds`));
      const from = Number(a.after ?? 0);
      const items = [...all, entry('db_seconds')].slice(from, from + 100);
      return Promise.resolve(page(items, from === 0 ? { next: '100' } : {}));
    });
    // The list isn't whole, so the source is asked.
    const plain = api.promBrowse.bind(api);
    api.promBrowse = async () => {
      const b = await plain();
      return {
        ...b,
        names: async (t, a, s) => {
          const r = await b.names(t, a, s);
          return a.what === 'metrics' && isPlain(a) ? { ...r, next: r.next ?? 'n' } : r;
        },
      };
    };
    await openProm('up', { api });
    search('function', 'divided');
    await press('function', /^\/, divided by another/);
    const find = await screen
      .findByRole('textbox', { name: 'Find the other metric' })
      .catch(() => screen.getByRole('searchbox'));
    act(() => {
      fireEvent.change(find, { target: { value: 'db seconds' } });
    });
    expect(
      await screen.findByRole('option', { name: /^db_seconds/ }, { timeout: 2_000 }),
    ).toBeInTheDocument();
  });
});

describe('unit:prom-lists-honest with a metric chosen', () => {
  /** A source of 6,700 metrics, a hundred a page. */
  const MANY = Array.from({ length: 6_700 }, (_, i) =>
    entry(`made_${String(i).padStart(4, '0')}_level`, { type: 'gauge' }),
  );
  const large = () =>
    withNames((a) => {
      if (a.what !== 'metrics' || a.only !== undefined || a.find !== undefined) return null;
      const from = Number(a.after ?? 0);
      return Promise.resolve(
        page(
          [
            ...(from === 0 ? [entry('http_requests_in_flight', { type: 'gauge' })] : []),
            ...MANY.slice(from, from + 100),
          ],
          { total: { n: MANY.length, is: 'exact' }, next: String(from + 100) },
        ),
      );
    });

  it('the list that stands aside isn’t read on: no more requests than choosing took before', async () => {
    const { api, lists } = large();
    const p = await openProm(undefined, { api });
    const calls = () => Object.values(lists).reduce((n, f) => n + f.mock.calls.length, 0);
    const further = () =>
      lists.names.mock.calls.filter((c) => c[1].what === 'metrics' && c[1].after !== undefined)
        .length;
    /** Until nothing has been asked for half a second. */
    const quiet = async () => {
      for (let before = -1; before !== calls();) {
        before = calls();
        await later(500);
      }
    };
    await quiet();
    let [n, pages] = [calls(), further()];
    await press('metric', /^http_requests_in_flight, /);
    await waitText(p, 'http_requests_in_flight');
    await quiet();
    expect(further()).toBe(pages);
    expect(calls() - n).toBeLessThanOrEqual(9);
    const grid = within(card('metric')).getByRole('grid');
    expect(grid).toHaveAttribute('aria-rowcount', '2');
    await press('label', /^service,/);
    await row('value', /^service checkout/);
    await quiet();
    [n, pages] = [calls(), further()];
    await press('value', /^service checkout/);
    await quiet();
    expect(further()).toBe(pages);
    expect(calls() - n).toBeLessThanOrEqual(5);
  });

  it('no number stands at Labels before those of the metric are there', async () => {
    const waiting: (() => void)[] = [];
    const { api } = listApi({
      facets: async (t, a, s) => {
        await new Promise<void>((r) => void waiting.push(r));
        return stubPromBrowse.facets(t, a, s);
      },
    });
    const p = await openProm(undefined, { api });
    const head = () => card('label').querySelector('h3')?.nextElementSibling?.textContent ?? '';
    await waitFor(() => {
      expect(head()).toBe('14');
    });
    await press('metric', /^http_requests_in_flight, /);
    await waitText(p, 'http_requests_in_flight');
    await later(50);
    // The rows from before stay, and nobody takes their number for its.
    expect(rows('label').length).toBeGreaterThan(5);
    expect(head()).not.toMatch(/\d/);
    await waitFor(() => {
      for (const go of waiting.splice(0)) go();
      expect(head()).toBe('3 of 14');
    });
  });
});
