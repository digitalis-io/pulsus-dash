// unit:prom-page-press: a press that waits for a read. Whatever else is done meanwhile ends it, presses wait for each other,
// and what they said goes with the text it was about (T09 §4.9).
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubPromBrowse } from '../../../api/stub/promBrowse';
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
      startMetrics: async (t, s) => {
        await new Promise<void>((r) => {
          go = r;
        });
        const m = await stubPromBrowse.startMetrics(t, s);
        const one = { name: 'jobs_done', type: 'counter', help: '', unit: '', series: 2, uses: 0 };
        return { ...m, metrics: [...m.metrics, one as (typeof m.metrics)[number]] };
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
        expect(card('function')).toHaveTextContent(SERVER);
      });
      await press('function', 'Take rate out');
      await waitFor(() => {
        expect(p.router.state.location.search).toContain('rate=off');
        expect(card('function')).not.toHaveTextContent(SERVER);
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
      expect(card('function')).not.toHaveTextContent(SERVER);
    });
    expect(rows('function').some((r) => r.startsWith('rate, ') && r.endsWith(', on'))).toBe(false);
  });
});
