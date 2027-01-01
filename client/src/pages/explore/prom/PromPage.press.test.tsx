// unit:prom-page-press: a press that waits for a read. Whatever else is done meanwhile ends it, presses wait for each other,
// and what they said goes with the text it was about (T09 §4.9).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
import { FactStore } from '../../../explore/prom/facts';
import {
  plannedAs,
  range,
  runKey,
  S1,
  ser,
  setDraft,
  spyRange,
  textbox,
  url,
} from '../../../test/exploreTestKit';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import {
  card,
  later,
  listApi,
  openProm,
  press,
  row,
  rows,
  said,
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

const Q = 'http_requests_in_flight{service="checkout"}';
const SLOW = 'payments_pool_waiting';
const WAITS = 'Looking up what fits…';

/** The page at `q`, whose reads about one metric wait for `go`. */
async function held(q = Q, extra = '') {
  const waiting: (() => void)[] = [];
  const { api } = listApi({
    facets: async (t, a, s) => {
      if (a.metric === SLOW) await new Promise<void>((r) => void waiting.push(r));
      return stubPromBrowse.facets(t, a, s);
    },
  });
  spyRange(api, [S1]);
  const p = await openProm(q, { api, extra });
  if (q === Q) await row('value', /^service checkout, \d/);
  // The editor comes by itself, later than the lists on a busy machine.
  await screen.findByRole('textbox', { name: 'PromQL query' });
  return {
    ...p,
    pressSlow: async () => {
      await press('metric', new RegExp(`^${SLOW}, `));
      await screen.findByText(WAITS);
    },
    go: async () => {
      for (const w of waiting.splice(0)) w();
      await later(60);
      for (const w of waiting.splice(0)) w();
      await later(60);
    },
  };
}

const button = (name: string) => screen.getByRole('button', { name });
const key = (k: string, more: object = {}) => fireEvent.keyDown(document.body, { key: k, ...more });
const undoIt = () => {
  fireEvent.click(
    within(document.querySelector<HTMLElement>('[data-prom-notice]') as HTMLElement).getByRole(
      'button',
      { name: 'Undo' },
    ),
  );
};

describe('unit:prom-page-press what ends a press that waits', () => {
  it('Clear', async () => {
    const p = await held();
    await p.pressSlow();
    fireEvent.click(button('Clear'));
    await waitText(p, '');
    await p.go();
    expect(p.text()).toBe('');
    expect(screen.queryByText(WAITS)).toBeNull();
  });

  it('typing', async () => {
    const p = await held();
    await p.pressSlow();
    setDraft('up');
    await p.go();
    expect(p.text()).toBe(Q);
    expect(textbox()).toHaveValue('up');
    expect(screen.queryByText(WAITS)).toBeNull();
  });

  it('Run', async () => {
    const p = await held();
    await p.pressSlow();
    runKey();
    await p.go();
    expect(p.text()).toBe(Q);
    expect(screen.queryByText(WAITS)).toBeNull();
  });

  it('Undo takes back just the press that waits, Redo ends it too', async () => {
    const p = await held('up');
    await press('metric', /^http_requests_in_flight, /);
    await waitText(p, 'http_requests_in_flight');
    await press('label', /^service, /);
    await press('value', /^service checkout, /);
    await waitText(p, Q);
    await row('value', /^service checkout, \d/);
    await p.pressSlow();
    fireEvent.click(button('Undo'));
    expect(screen.queryByText(WAITS)).toBeNull();
    expect(p.text()).toBe(Q);
    fireEvent.click(button('Undo'));
    await waitText(p, 'http_requests_in_flight');
    fireEvent.click(button('Undo'));
    await waitText(p, 'up');
    key('z', { ctrlKey: true, shiftKey: true });
    await waitText(p, 'http_requests_in_flight');
    key('z', { ctrlKey: true, shiftKey: true });
    await waitText(p, Q);
    await p.pressSlow();
    key('z', { ctrlKey: true, shiftKey: true });
    await p.go();
    expect(p.text()).toBe(Q);
  }, 15_000);

  it('the browser’s Back', async () => {
    const p = await held();
    await press('function', /^max, /);
    await waitText(p, `max(${Q})`);
    await p.pressSlow();
    await act(async () => {
      await p.router.navigate(-1);
    });
    await waitText(p, Q);
    await p.go();
    expect(p.text()).toBe(Q);
  });

  it('another tenant, and another time range', async () => {
    const p = await held();
    await p.pressSlow();
    await act(async () => {
      await p.router.navigate(url(undefined, '', 'sandbox'));
    });
    await p.go();
    expect(p.router.state.location.pathname).toBe('/t/sandbox/query/promql');
    expect(p.text()).toBe('');
    cleanup();
    const r = await held();
    await r.pressSlow();
    await act(async () => {
      await r.router.navigate(url(Q, '', 'demo', 'from=now-3h&to=now&refresh=off'));
    });
    await r.go();
    expect(r.text()).toBe(Q);
    expect(r.router.state.location.search).toContain('now-3h');
  });
});

describe('unit:prom-page-press a row under the pointer', () => {
  it.each([
    ['the first metric', undefined, /^http_requests_in_flight, /],
    ['another metric', 'http_requests_in_flight', /^http_requests_total, /],
  ])('labels stay while those of %s are read, and a press on one counts', async (_, q, metric) => {
    let answer = (): void => undefined;
    const held = new Promise<void>((r) => {
      answer = r;
    });
    let isHeld = false;
    const { api } = listApi({
      facets: async (...a) => {
        if (isHeld) await held;
        return stubPromBrowse.facets(...a);
      },
    });
    const p = await openProm(q, { api });
    const label = await row('label', 'Group by namespace');
    isHeld = true;
    await press('metric', metric);
    await waitFor(() => {
      expect(p.text()).toContain(q === undefined ? 'in_flight' : 'total');
    });
    await later(50);
    // The same element: between the button's down and its up nothing took it away.
    expect(label.isConnected).toBe(true);
    fireEvent.click(label);
    answer();
    if (q === undefined) await waitText(p, 'avg by (namespace) (http_requests_in_flight)');
    else
      await waitFor(() => {
        expect(p.text().includes('namespace') || said() !== '').toBe(true);
      });
  });

  it('values stay while those of another metric are read', async () => {
    let isHeld = false;
    const { api } = listApi({
      facets: (...a) => (isHeld ? new Promise(() => undefined) : stubPromBrowse.facets(...a)),
    });
    await openProm('http_requests_in_flight', { api });
    await press('label', /^service,/);
    const value = await row('value', /^service cart/);
    isHeld = true;
    await press('metric', /^http_requests_total, /);
    await later(50);
    expect(value.isConnected).toBe(true);
  });
});

describe('unit:prom-page-press a kept row whose labels can’t be read', () => {
  const REFUSED = 'The labels couldn’t be read, so nothing was changed.';
  /** The page at `http_requests_total` or `q`, with `route` in hand or not, whose next reads fail at `fail`. */
  async function failing(hand: boolean, q = 'http_requests_total') {
    let fail = (): void => undefined;
    const failed = new Promise<void>((r) => {
      fail = r;
    });
    let isHeld = false;
    const { api } = listApi({
      facets: async (...a) => {
        if (!isHeld) return stubPromBrowse.facets(...a);
        await failed;
        throw new Error('no answer');
      },
    });
    const p = await openProm(q, { api });
    if (hand) await press('label', /^route,/);
    return {
      ...p,
      hold: () => {
        isHeld = true;
      },
      fail,
    };
  }

  it.each([
    ['label', false, 'Group by route'],
    ['value', true, /^route \/pay/],
    ['value', true, /^Not \/pay/],
  ] as const)('a %s is refused in words', async (list, hand, name) => {
    const p = await failing(hand);
    await row(list, name);
    p.hold();
    await press('metric', /^http_requests_in_flight, /);
    await waitFor(() => {
      expect(p.text()).toContain('in_flight');
    });
    const before = p.text();
    await press(list, name);
    p.fail();
    await waitFor(
      () => {
        expect(said()).toContain(REFUSED);
      },
      { timeout: 5000 },
    );
    expect(p.text()).toBe(before);
    expect(screen.queryByText(WAITS)).toBeNull();
  });

  it('nor is a label written that was pressed while the metric still waited', async () => {
    const p = await failing(false, 'http_requests_total{service="checkout"}');
    await row('label', 'Group by code');
    p.hold();
    await press('metric', /^http_requests_in_flight, /);
    await screen.findByText(WAITS);
    await press('label', 'Group by code');
    p.fail();
    await waitFor(
      () => {
        expect(said()).toContain(REFUSED);
      },
      { timeout: 5000 },
    );
    expect(p.text()).not.toContain('code');
  });
});

describe('unit:prom-page-press several presses', () => {
  it('wait for each other, and each is made in its turn', async () => {
    const p = await held();
    await p.pressSlow();
    await press('function', /^max, /);
    expect(p.text()).toBe(Q);
    await p.go();
    await waitText(p, `max(${SLOW}{service="checkout"})`);
  });

  it('another metric takes the place of the one that waits, not of what was pressed after it', async () => {
    const p = await held();
    await p.pressSlow();
    await press('metric', /^cache_hits_total, /);
    await waitText(p, 'rate(cache_hits_total{service="checkout"}[w])');
    cleanup();
    const r = await held();
    await r.pressSlow();
    await press('function', /^max, /);
    await press('metric', /^go_goroutines, /);
    await r.go();
    await waitText(r, 'max(go_goroutines{service="checkout"})');
  });

  it('what each of them did beside is said, and one Undo takes back all that', async () => {
    const q = 'sum by (route) (rate(http_requests_total{service="checkout"}[5m]))';
    const p = await held(q);
    await p.pressSlow();
    await press('function', /^max, /);
    await p.go();
    await waitText(p, `max(${SLOW}{service="checkout"})`);
    expect(said()).toContain('no longer grouped by route');
    undoIt();
    await waitText(p, q);
    expect(said()).toBe('');
  });

  it('a type that isn’t read yet is waited for', async () => {
    let go: () => void = () => undefined;
    const { api } = listApi({
      names: async (t, a, s) => {
        if (a.what === 'labels' || a.only === undefined) return stubPromBrowse.names(t, a, s);
        await new Promise<void>((r) => {
          go = r;
        });
        const one = {
          name: 'jobs_done',
          type: 'counter',
          uses: 0,
          checked: true,
          many: false,
        } as const;
        return { items: [one], listed: 'all', minFind: 1, missing: [] };
      },
    });
    const p = await openProm('jobs_done', { api });
    await press('function', /^sum, /);
    await later(30);
    expect(p.text()).toBe('jobs_done');
    go();
    await waitText(p, 'sum(rate(jobs_done[w]))');
  });
});

describe('unit:prom-page-press a press that waits its turn means what was pressed', () => {
  const GONE = 'What you pressed is no longer in the query.';
  /** The page at `q`; what is read about `slow` waits. */
  async function at(q: string, slow: string) {
    const waiting: (() => void)[] = [];
    const { api } = listApi({
      facets: async (t, a, s) => {
        if (a.metric === slow) await new Promise<void>((r) => void waiting.push(r));
        return stubPromBrowse.facets(t, a, s);
      },
    });
    spyRange(api, [S1]);
    const p = await openProm(q, { api });
    await later(80);
    return {
      ...p,
      slow: async () => {
        // It has none of the filters, so it stands behind those that have, which are a press away themselves.
        const all = card('metric').querySelector('[data-all-metrics]');
        if (all !== null) fireEvent.click(all);
        const others = within(card('metric')).queryByRole('button', { name: /without these$/ });
        if (others !== null) fireEvent.click(others);
        await press('metric', new RegExp(`^${slow}, `));
        await screen.findByText(WAITS);
      },
      go: async () => {
        for (let i = 0; i < 3; i++) {
          for (const w of waiting.splice(0)) w();
          await later(50);
        }
      },
    };
  }
  const F = 'http_requests_in_flight{service="checkout"}';

  it('× on a step takes out that step, wherever it stands by then', async () => {
    const p = await at(`max(${F})`, 'http_requests_total');
    await p.slow();
    await press('function', 'Take max out');
    await p.go();
    await waitText(p, 'rate(http_requests_total{service="checkout"}[w])');
  });

  it('… also when a step before it went', async () => {
    const p = await at('sum(rate(http_requests_total{service="checkout"}[5m]))', SLOW);
    await p.slow();
    await press('function', 'Take sum out');
    await p.go();
    await waitText(p, `${SLOW}{service="checkout"}`);
  });

  it('… and says so when it is gone itself', async () => {
    const p = await at('sum(rate(http_requests_total{service="checkout"}[5m]))', SLOW);
    await p.slow();
    await press('function', 'Take rate out');
    await p.go();
    await waitText(p, `sum(${SLOW}{service="checkout"})`);
    expect(said()).toContain(GONE);
  });

  it('a second press on a function takes back the first', async () => {
    const p = await at(F, SLOW);
    await p.slow();
    await press('function', /^max, /);
    await press('function', /^max, /);
    await p.go();
    await waitText(p, `${SLOW}{service="checkout"}`);
    expect(said()).not.toContain('The query says so already');
  });

  it('a value that was taken off isn’t ticked, when its filter went before', async () => {
    const p = await at('container_memory_cache{pod="pod-10"}', SLOW);
    await press('label', /^pod, /);
    const ticked = await row('value', /^pod pod-10/);
    await p.slow();
    fireEvent.click(ticked);
    await p.go();
    await waitText(p, SLOW);
  });

  it('× on a label takes off what is left of it', async () => {
    const q =
      'sum by (service, route) (rate(http_requests_total{route="/pay",service="checkout"}[5m]))';
    const p = await at(q, SLOW);
    await row('label', 'Take service out');
    await p.slow();
    await press('label', 'Group by service');
    await press('label', 'Take service out');
    await p.go();
    await waitText(p, `sum(${SLOW})`);
  });

  it('× on a metric doesn’t take out the one that came in its place', async () => {
    const p = await at(F, SLOW);
    await p.slow();
    await press('metric', 'Take http_requests_in_flight out');
    await p.go();
    await waitText(p, `${SLOW}{service="checkout"}`);
    expect(said()).toContain(GONE);
  });
});

describe('unit:prom-page-press an error that nobody expected', () => {
  it('is said, and the presses after it are made', async () => {
    const shown = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const p = await held();
    await p.pressSlow();
    await press('function', /^max, /);
    let once = true;
    vi.spyOn(FactStore.prototype, 'labelsOf').mockImplementation((m) => {
      if (once && m === SLOW) {
        once = false;
        throw new Error('unexpected');
      }
      return ['service', 'job', 'namespace'];
    });
    await p.go();
    await waitText(p, `max(${Q})`);
    expect(said()).toContain('This didn’t work.');
    expect(shown.mock.calls.flat().map(String)).toContain('Error: unexpected');
    await press('function', /^max, /);
    await waitText(p, Q);
    vi.restoreAllMocks();
  });
});

describe('unit:prom-page-press what was said, and what is taken back', () => {
  it('goes when the browser’s Back leads to another query', async () => {
    const q = 'sum by (route) (rate(http_requests_total[5m]))';
    const p = await openProm(q);
    await press('metric', /^http_requests_in_flight, /);
    await waitText(p, 'sum(http_requests_in_flight)');
    await waitFor(() => {
      expect(said()).toContain('no longer grouped by route');
    });
    await act(async () => {
      await p.router.navigate(-1);
    });
    await waitText(p, q);
    await waitFor(() => {
      expect(said()).toBe('');
    });
  });

  it.each([1, 2])('Back before the page has drawn the query of %d presses', async (n) => {
    const p = await openProm('sum(http_requests_in_flight)');
    const max = await row('function', /^max, /);
    const min = await row('function', /^min, /);
    // The address goes on and back within one drawing of the page.
    await act(async () => {
      fireEvent.click(max);
      if (n === 2) fireEvent.click(min);
      await p.router.navigate(-n);
    });
    await waitText(p, 'sum(http_requests_in_flight)');
    await waitFor(() => {
      expect(document.querySelector('[data-step="sum"]')).not.toBeNull();
    });
    expect(document.querySelector('[data-step="max"], [data-step="min"]')).toBeNull();
    await press('function', /^avg, /);
    await waitText(p, 'avg(http_requests_in_flight)');
  });

  /** The router has the entry; what it draws waits for the end of `act`. */
  const inHistory = () => new Promise((r) => setTimeout(r, 0));
  it('Back by one of two presses, before the page has drawn either', async () => {
    const p = await openProm('sum(http_requests_in_flight)');
    const group = await row('label', 'Group by service');
    const max = await row('function', /^max, /);
    await act(async () => {
      fireEvent.click(max);
      await inHistory();
      fireEvent.click(group);
      await inHistory();
      await p.router.navigate(-1);
    });
    await waitText(p, 'max(http_requests_in_flight)');
    await waitFor(() => {
      expect(document.querySelector('[data-step="max"]')).not.toBeNull();
    });
    expect(steps()).not.toHaveTextContent('service');
    // The next press edits what the address says, and Undo goes on from there.
    await press('function', /^avg, /);
    await waitText(p, 'avg(http_requests_in_flight)');
    fireEvent.click(button('Undo'));
    await waitText(p, 'max(http_requests_in_flight)');
    fireEvent.click(button('Undo'));
    await waitText(p, 'sum(http_requests_in_flight)');
  });

  it('a press, Undo and Back, before the page has drawn any of it', async () => {
    const p = await openProm('sum(http_requests_in_flight)');
    const max = await row('function', /^max, /);
    await act(async () => {
      fireEvent.click(max);
      await inHistory();
      fireEvent.click(button('Undo'));
      await inHistory();
      await p.router.navigate(-1);
    });
    await waitText(p, 'max(http_requests_in_flight)');
    await waitFor(() => {
      expect(document.querySelector('[data-step="max"]')).not.toBeNull();
    });
  });

  it('Undo brings back a counter as it is', async () => {
    const { api } = listApi();
    const calls = spyRange(api, [S1]);
    const p = await openProm('http_requests_total', { api, extra: '&rate=off' });
    act(() => {
      resizeAll(1000, 240);
    });
    await press('function', /^max, /);
    await waitText(p, 'max(http_requests_total)');
    fireEvent.click(button('Undo'));
    await waitText(p, 'http_requests_total');
    expect(p.router.state.location.search).toContain('rate=off');
    // Its rate was never asked for.
    expect(calls.map((c) => [c.req.query, c.req.rate])).toEqual([
      ['http_requests_total', false],
      ['max(http_requests_total)', true],
    ]);
  });
});

describe('unit:prom-page-press what is ticked goes off', () => {
  it.each([
    ['up{job="$v"}', 'up'],
    ['up{job=~"shop|"}', 'up'],
    ['up{job!~"shop|"}', 'up'],
    ['up{job=~"sh.*",instance!=""}', 'up{instance!=""}'],
    ['up{job="$v"} / up{job="$v",instance!=""}', 'up / up{instance!=""}'],
  ])('%s', async (q, want) => {
    const p = await openProm(q);
    await press('label', /^job, filtered/);
    const ticked = await waitFor(() => {
      const el = card('value').querySelector<HTMLElement>('[aria-selected="true"] [data-main]');
      if (el === null) throw new Error('nothing ticked');
      return el;
    });
    fireEvent.click(ticked);
    await waitText(p, want);
  });

  it('a filter that a step writes over stays, also from Labels', async () => {
    const q =
      'label_replace(http_requests_in_flight{service="checkout"}, "service", "$1", "job", "(.*)")';
    const p = await openProm(q);
    fireEvent.click(
      await waitFor(() => within(card('label')).getByRole('button', { name: 'Take service out' })),
    );
    await waitFor(() => {
      expect(said()).toBe('This part is written by hand. Change it in the text.');
    });
    expect(p.text()).toBe(q);
  });
});

describe('unit:prom-page-press the server’s rate', () => {
  const SERVER = 'set by the server';
  it.each(['_bucket', '_count', '_sum'])(
    'of a histogram’s %s shows, and goes off',
    async (part) => {
      const q = `http_request_duration_seconds${part}`;
      const { api } = listApi();
      const planned = plannedAs(`rate(${q}[1m])`, { rateCandidate: true, rateApplied: true });
      spyRange(api, [range([ser(1, { job: 'a' }, [1, 2])], undefined, planned)]);
      const p = await openProm(q, { api });
      act(() => {
        resizeAll(1000, 240);
      });
      await waitFor(() => {
        expect(steps()).toHaveTextContent(SERVER);
      });
      await press('function', 'Take rate out');
      await waitFor(() => {
        expect(p.router.state.location.search).toContain('rate=off');
        expect(steps()).not.toHaveTextContent(SERVER);
      });
    },
  );

  it('is what the server says it did, whatever the type', async () => {
    const { api } = listApi();
    spyRange(api, [S1]);
    await openProm('http_requests_total', { api });
    act(() => {
      resizeAll(1000, 240);
    });
    await screen.findByRole('table');
    // The plan of S1 has none.
    await waitFor(() => {
      expect(steps()).not.toHaveTextContent(SERVER);
    });
    expect(rows('function').some((r) => r.startsWith('rate, ') && r.endsWith(', on'))).toBe(false);
  });
});

describe('unit:prom-page-press the last press wins', () => {
  const now = Q.replace('http_requests_in_flight', SLOW);
  it('max, min, max behind a press that waits ends with max', async () => {
    const p = await held();
    await p.pressSlow();
    await press('function', /^max, /);
    await press('function', /^min, /);
    await press('function', /^max, /);
    await p.go();
    await waitText(p, `max(${now})`);
    expect(said()).not.toContain('no longer in the query');
  });
  it('a value turned round and back stays as it was', async () => {
    const p = await held();
    await p.pressSlow();
    await press('value', 'Not checkout');
    await press('value', /^service checkout/);
    await p.go();
    await waitText(p, now);
    expect(said()).not.toContain('says so already');
  });
});
