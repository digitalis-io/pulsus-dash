/**
 * `unit:trace-page` (SRF-042, SRF-085, SRF-086): the page of one trace on the stub: its sentence and facts, the chain at the
 * moment, a step's sheet, another split, the table, the logs, and what it says when a trace is missing, broken or cut off.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../test/editorDom';
import typical from '../../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import { linesFor, textOf } from '../../../api/stub/traces/build';
import { deep, wide } from '../../../api/stub/traces/large';
import { StubApi } from '../../../api/StubApi';
import type { TracesApi } from '../../../api/traces';
import { ApiError } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { FakeTraceWorker, traceWorkers } from '../../../test/fakeTraceWorker';
import { chunksOf } from '../../../test/traceKit';
import { locationOf, renderApp } from '../../../test/renderApp';
import { names } from './useBefore';
import { selectorOf } from './useLogs';

const id = (n: number) => `7ace${String(n).padStart(28, '0')}`;
const page = (n: number, search = '') => `/t/demo/query/traceql/trace/${id(n)}${search}`;

beforeEach(() => {
  traceWorkers.length = 0;
  vi.stubGlobal('Worker', FakeTraceWorker);
  installResizeObserver();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const sentence = async () =>
  within(await screen.findByRole('main')).findByRole('heading', { level: 2 });

/** The stub, whose trace is `body`; `also` replaces more of it. */
function apiOf(body: string | (() => Promise<never>), also: Partial<TracesApi> = {}) {
  const api = new StubApi();
  const all = api.traces.bind(api);
  vi.spyOn(api, 'traces').mockImplementation(async () => ({
    ...(await all()),
    trace: (_t, _i, _a, on) => {
      if (typeof body !== 'string') return body();
      for (const c of chunksOf(body)) on(c);
      return Promise.resolve();
    },
    ...also,
  }));
  return api;
}

describe('unit:trace-page', () => {
  it('says who held the request, and all about it, without a word of its own for what splits it', async () => {
    renderApp(page(1));
    expect(await sentence()).toHaveTextContent(
      'made-up-fraud held this request for 1.77 s of 2.84 s, in wait for connection. Three attempts, each stopped after 604 ms.',
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('POST /checkout');
    expect(screen.getByText(/at 1 Jan 12:05:00/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Split by service\.name, 8 values/ })).toBeVisible();
    const finds = within(screen.getByRole('group', { name: 'What stands out' }));
    expect(finds.getAllByRole('button').map((b) => b.textContent)).toEqual([
      '18 in a rowSELECT stock, 261 ms, could be one',
      '3 attemptscall fraud /score, 2.05 s in all',
      '3 errors began in made-up-fraudstopped at made-up-payments, which carried on',
    ]);
    expect(await screen.findByText('818 ms')).toBeInTheDocument();
  });

  it('shows the chain at the moment, with what the step said', async () => {
    renderApp(page(1));
    await sentence();
    const moment = within(screen.getByRole('region', { name: 'At this moment' }));
    expect(moment.getByText('750 ms')).toBeInTheDocument();
    expect(moment.getByText('Nothing else was at work')).toBeInTheDocument();
    const chain = moment.getAllByRole('button').filter((b) => b.hasAttribute('aria-pressed'));
    expect(chain).toHaveLength(8);
    expect(chain[0]).toHaveTextContent('has waited 750 ms');
    expect(chain[7]).toHaveTextContent('held it for 589 ms');
    expect(await moment.findByText('connection pool exhausted, 40 of 40 in use')).toBeVisible();
    expect(moment.getByText(/pool is full\s+waiting 212/)).toBeInTheDocument();
  });

  it('goes along the path with the arrows and speaks each step', async () => {
    const { user } = renderApp(page(1));
    await sentence();
    screen.getByRole('application').focus();
    await user.keyboard('{ArrowRight}');
    const moment = within(screen.getByRole('region', { name: 'At this moment' }));
    await waitFor(() => {
      expect(moment.getByText('1.044 s')).toBeInTheDocument();
    });
    expect(screen.getByText(/made-up-fraud, load features, held it for/)).toBeInTheDocument();
    await user.keyboard('{ArrowLeft}');
    await waitFor(() => {
      expect(moment.getByText('750 ms')).toBeInTheDocument();
    });
    await user.keyboard('e');
    await waitFor(() => {
      expect(moment.getByText(/^1\.43\d s$/)).toBeInTheDocument();
    });
  });

  it('opens a step, whose address opens it again, and closes it', async () => {
    const { user, router, view } = renderApp(page(1));
    await sentence();
    await user.click(screen.getByRole('button', { name: 'Open step' }));
    const sheet = await screen.findByRole('complementary', { name: 'wait for connection' });
    expect(within(sheet).getByRole('heading', { name: 'wait for connection' })).toHaveFocus();
    expect(await within(sheet).findByText('pool.waiting')).toBeInTheDocument();
    expect(
      within(sheet).getByText('Failed: connection pool exhausted, 40 of 40 in use'),
    ).toBeVisible();
    const address = locationOf(router);
    expect(address).toContain('step=4ad91ee0fec74f83');
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('complementary', { name: 'wait for connection' })).toBeNull();
    });
    expect(screen.getByRole('button', { name: 'Open step' })).toHaveFocus();
    view.unmount();
    renderApp(address);
    expect(await screen.findByRole('complementary', { name: 'wait for connection' })).toBeVisible();
  });

  it('splits by another attribute, keeps it for the next trace, and goes back', async () => {
    const { user, router, view } = renderApp(page(1));
    await sentence();
    await user.click(screen.getByRole('button', { name: /^Split by/ }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitemradio')
        .map((x) => x.textContent),
    ).toEqual(['service.name8 values', 'k8s.pod.name8 values', 'name of the step']);
    await user.click(within(menu).getByRole('menuitemradio', { name: /name of the step/ }));
    await waitFor(async () => {
      expect(await sentence()).toHaveTextContent(
        /^wait for connection held this request for 1\.77 s/,
      );
    });
    expect(locationOf(router)).toContain('split=name');
    await act(() => router.navigate(-1));
    await waitFor(async () => {
      expect(await sentence()).toHaveTextContent(/^made-up-fraud held/);
    });
    view.unmount();
    renderApp(page(6));
    expect(await screen.findByRole('button', { name: /^Split by name of the step/ })).toBeVisible();
  });

  it.each([
    [
      6,
      /^made-up-packing held this request for 5\.14 s of 9\.40 s, in wrap\./,
      /^Split by hall, 4/,
    ],
    [5, /^read held this trace for 410 ms of 900 ms/, /^Split by name of the step/],
  ])('trace %i has no service, and the page has no such word', async (n, words, split) => {
    renderApp(page(n));
    expect(await sentence()).toHaveTextContent(words);
    expect(screen.getByRole('button', { name: split })).toBeVisible();
    expect(screen.getByRole('main').textContent).not.toMatch(/service/i);
  });

  it('has the same as a table, by its button and by Shift+T', async () => {
    const { user } = renderApp(page(1));
    await sentence();
    await user.click(screen.getByRole('button', { name: 'Show the steps as a table (Shift+T)' }));
    expect(await screen.findByRole('grid', { name: 'Steps of the trace' })).toHaveAttribute(
      'aria-rowcount',
      '67',
    );
    await user.keyboard('{Shift>}T{/Shift}');
    expect(await screen.findByRole('application')).toBeVisible();
  });

  it('goes to the logs of the moment with the labels that the logs have', async () => {
    const { user, router } = renderApp(page(1));
    await sentence();
    await user.click(await screen.findByRole('button', { name: 'Logs of this moment' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/query/logql');
    });
    const search = new URLSearchParams(router.state.location.search);
    expect(search.get('q')).toBe(`{service_name="made-up-fraud"} |= "${id(1)}"`);
    expect(search.get('from')).toBe('2026-01-01T12:04:55.750Z');
    expect(search.get('to')).toBe('2026-01-01T12:05:05.750Z');
  });

  it('without such a label the way to the logs is off, with the reason', async () => {
    renderApp(page(6));
    await sentence();
    expect(
      await screen.findByRole('button', { name: /^Logs of this moment\. The logs have no label/ }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  it('names what changed in the hour before, if it names who held', async () => {
    const api = apiOf(typical);
    const at = Date.UTC(2026, 0, 1, 11, 54);
    const event = { end_at: null, kind: 'deploy' as const, tags: [], entity: null };
    vi.spyOn(api, 'listAnnotations').mockResolvedValue({
      items: [
        { ...event, id: '1', at, text: 'made-up-fraud 2.31.0 went live' },
        { ...event, id: '2', at: at + 60_000, text: 'made-up-fraudster 1.0 went live' },
      ],
      truncated: false,
      applied: {},
      next: null,
      orgWideHidden: 0,
    });
    renderApp(page(1), { api });
    expect(
      await screen.findByText('“made-up-fraud 2.31.0 went live” 11 min before'),
    ).toBeInTheDocument();
  });

  it('a long chain shows its ends, and the rest when it is asked', async () => {
    const { user } = renderApp(page(3));
    await sentence();
    await user.click(screen.getByRole('button', { name: /^Show the [\d,]+ steps between$/ }));
    expect(
      await screen.findByRole('button', { name: /more steps between aren’t listed/ }),
    ).toBeDisabled();
    expect(deep()).toHaveLength(5_000);
  });
});

describe('a trace that isn’t whole', () => {
  it('missing: says so, with the id', async () => {
    renderApp('/t/demo/query/traceql/trace/0123456789abcdef');
    expect(await screen.findByText('There is no trace with this id')).toBeInTheDocument();
    expect(screen.getByText(/0123456789abcdef/)).toBeInTheDocument();
  });

  it('ended early: shows what came, and reads it again', async () => {
    const { user } = renderApp(page(1), {
      api: apiOf(typical.trim().split('\n').slice(0, 4).join('\n') + '\n'),
    });
    expect(await sentence()).toHaveTextContent(/^made-up-fraud held/);
    expect(await screen.findByRole('alert')).toHaveTextContent('The answer ended early.');
    const read = traceWorkers.length;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(traceWorkers.length).toBeGreaterThan(read);
    });
    // The picture of before stays meanwhile.
    expect(await sentence()).toBeVisible();
  });

  it('refused: says why, and tries again', async () => {
    const refuse = () => Promise.reject(new ApiError('busy', 'too many'));
    renderApp(page(1), { api: apiOf(refuse) });
    expect(await screen.findByText('The trace could not be read')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  it('cut off: at least so many, and nobody is named', async () => {
    const cut = { why: 'spans' as const, total: 187_000 };
    const steps = linesFor({ id: id(7), startNs: '1767269100000000000', steps: wide(500), cut });
    renderApp(page(7), { api: apiOf(textOf(steps)) });
    expect(await sentence()).toHaveTextContent(
      'At least 187,000 steps. Too large to read whole, so nobody is named.',
    );
    expect(screen.getByText(/500 of at least 187,000 steps shown, in/)).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'What stands out' })).toBeNull();
  });

  it('slow: says for how long after two seconds, and can be stopped', async () => {
    const { user } = renderApp(page(1), { api: apiOf(() => new Promise<never>(() => undefined)) });
    expect(await screen.findByText('Reading the trace…')).toBeInTheDocument();
    expect(await screen.findByText(/^Still reading, \d seconds so far$/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Stopped before all of it was read.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Read again' })).toBeVisible();
  });

  it('left: the worker ends', async () => {
    const { router } = renderApp(page(1));
    await sentence();
    await act(() => router.navigate('/t/demo/boards'));
    expect(traceWorkers.every((w) => w.ended)).toBe(true);
  });
});

describe('small rules', () => {
  it('an event names a value as a word of its own', () => {
    expect(names('Fraud 2.31 is live', 'fraud')).toBe(true);
    expect(names('fraud-db is live', 'fraud')).toBe(false);
    expect(names('antifraud, then fraud.', 'fraud')).toBe(true);
    expect(names('anything', '')).toBe(false);
  });

  it('a selector has the labels there are, by their name or as one writes it in logs', () => {
    const where = [
      ['hall.name', 'a "b"'],
      ['site', 'north'],
      ['hall_name', 'other'],
      ['empty', ''],
    ] as const;
    expect(selectorOf(where, ['hall_name', 'site', 'empty'])).toBe(
      '{hall_name="a \\"b\\"", site="north"}',
    );
    expect(selectorOf(where, ['level'])).toBeNull();
  });
});
