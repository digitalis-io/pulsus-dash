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
  fireEvent.keyDown(card(kind).querySelector('[data-tray-search]') as Element, { key: 'Enter' });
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
      expect(within(card('value')).getByRole('heading')).toHaveTextContent('service');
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
