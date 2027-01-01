/**
 * `unit:trace-page` (SRF-042, SRF-085, SRF-086): the page of one trace on the stub: its sentence and facts, the chain at the
 * moment, a step's sheet, another split, the table, the logs, and what it says when a trace is missing, broken or cut off.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../test/editorDom';
import typical from '../../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import { linesFor, textOf } from '../../../api/stub/traces/build';
import { broken, deep, wide } from '../../../api/stub/traces/large';
import { StubApi } from '../../../api/StubApi';
import type { TracesApi } from '../../../api/traces';
import { ApiError } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { FakeTraceWorker, traceWorkers } from '../../../test/fakeTraceWorker';
import { chunksOf, linesOfSteps, step } from '../../../test/traceKit';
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
    expect(screen.getByRole('button', { name: /^8 service\.name: change/ })).toBeVisible();
    const finds = within(screen.getByRole('group', { name: 'What stands out' }));
    expect(finds.getAllByRole('button').map((b) => b.textContent)).toEqual([
      '18 in a rowSELECT stock, 261 ms, could be one',
      '3 attemptscall fraud /score, 2.05 s in all',
      '3 errors began in made-up-fraudstopped at made-up-payments, which carried on',
    ]);
    expect(await screen.findByText('818 ms')).toBeInTheDocument();
  });

  it('says who held it at the moment and what the step said; who called it stands in its details', async () => {
    const { user } = renderApp(page(1));
    await sentence();
    const moment = within(screen.getByRole('region', { name: 'At this moment' }));
    expect(moment.getByText('750 ms')).toBeInTheDocument();
    expect(moment.getByText('Nothing else was at work')).toBeInTheDocument();
    expect(moment.getByText('made-up-fraud').parentElement).toHaveTextContent(
      'wait for connection',
    );
    expect(await moment.findByText('connection pool exhausted, 40 of 40 in use')).toBeVisible();
    expect(moment.getByText(/pool is full\s+waiting 212/)).toBeInTheDocument();

    await user.click(moment.getByRole('button', { name: 'Open step' }));
    const sheet = await screen.findByRole('complementary', { name: 'wait for connection' });
    const callers = within(sheet).getAllByRole('listitem').slice(0, 7);
    expect(callers.map((c) => c.textContent)).toEqual([
      expect.stringMatching(/^made-up-edge POST \/checkout/),
      expect.stringMatching(/^made-up-checkout/),
      expect.stringMatching(/^made-up-payments/),
      expect.stringMatching(/^made-up-payments/),
      expect.stringMatching(/^made-up-payments/),
      expect.stringMatching(/^made-up-fraud/),
      expect.stringMatching(/^made-up-fraud load features/),
    ]);
    await user.click(within(sheet).getByRole('button', { name: /^made-up-fraud load features/ }));
    expect(await screen.findByRole('complementary', { name: 'load features' })).toBeVisible();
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
    await user.click(screen.getByRole('button', { name: /: change what the lanes are$/ }));
    const menu = await screen.findByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitemradio')
        .map((x) => x.textContent),
    ).toEqual([
      'service.name8 values',
      'k8s.pod.name8 values',
      'name of the step',
      'one row for each step',
    ]);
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
    expect(await screen.findByRole('button', { name: /^\d+ name of the step:/ })).toBeVisible();
  });

  it.each([
    [6, /^made-up-packing held this request for 5\.14 s of 9\.40 s, in wrap\./, /^4 hall:/],
    [5, /^read held this trace for 410 ms of 900 ms/, /^One row for each step:/],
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
    await user.click(screen.getByRole('button', { name: 'Open step' }));
    await user.click(
      await screen.findByRole('button', { name: /^Show the [\d,]+ steps between$/ }),
    );
    expect(
      await screen.findByRole('button', { name: /more steps between aren’t listed/ }),
    ).toBeDisabled();
    expect(deep()).toHaveLength(5_000);
  });
});

describe('a trace that nothing splits', () => {
  const rowsSplit = { name: 'One row for each step: change what the rows are' };
  const moment = () => screen.getByRole('region', { name: 'At this moment' });

  it('shows a row for each step, says what the colour tells, and counts what is folded', async () => {
    renderApp(page(9));
    expect(await sentence()).toHaveTextContent(/^SELECT stock held this request for/);
    expect(screen.getByRole('button', rowsSplit)).toBeVisible();
    expect(screen.getByText('59 steps,')).toBeInTheDocument();
    expect(screen.getByText('30 steps folded into 2 rows')).toBeInTheDocument();
    const colours = within(screen.getByRole('list', { name: 'The colour is the kind of step' }));
    expect(colours.getAllByRole('listitem').map((x) => x.textContent)).toEqual([
      'own work',
      'calls another',
      'serves a call',
      'sends a message',
    ]);
    expect(screen.getByRole('application')).toHaveAccessibleName(/^One row for each of 59 steps/);
  });

  it('says a name once: at the moment, among the callers, in the details and when it is spoken', async () => {
    const { user } = renderApp(page(9));
    await sentence();
    expect(moment().textContent).toMatch(/SELECT stock/);
    expect(moment().textContent).not.toMatch(/SELECT stock SELECT stock/);
    screen.getByRole('application').focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByText(/^[\d.]+ ms: load lines, held it for/)).toBeInTheDocument();
    await user.keyboard('{Enter}');
    const sheet = await screen.findByRole('complementary', { name: 'load lines' });
    expect(sheet.textContent.match(/load lines/g)).toHaveLength(1);
    const callers = within(sheet).getAllByRole('button', { name: /^(GET \/basket|load basket) / });
    expect(callers.map((x) => x.textContent)).toEqual(['GET /basket 640 ms', 'load basket 324 ms']);
  });

  it('tells the failures of a run from those below its steps', async () => {
    const root = step(null, 'import', 0, 1000);
    const calls = Array.from({ length: 12 }, (_, k) =>
      step(root, 'write order', k * 80, k * 80 + 70),
    );
    const inner = step(calls[5] ?? root, 'INSERT', 405, 450, { status: 2 });
    const { user } = renderApp(page(1), { api: made([root, ...calls, inner]) });
    await sentence();
    screen.getByRole('application').focus();
    // The run held longest: to the row above it, and back.
    await user.keyboard('{ArrowUp}{ArrowDown}');
    expect(
      await screen.findByText(/^12 × write order, folded\..*, 1 failed below them$/),
    ).toBeInTheDocument();
  });

  it('by the keys from row to row, and a run opens with Space', async () => {
    const { user } = renderApp(page(9));
    await sentence();
    const rows = screen.getByRole('application');
    rows.focus();
    // From the run that held longest: the row below it, and back.
    await user.keyboard('{ArrowDown}');
    expect(await screen.findByText(/: sign pictures, /)).toBeInTheDocument();
    await user.keyboard('{ArrowUp}');
    expect(
      await screen.findByText(/^18 × SELECT stock, folded\. Space opens them/),
    ).toBeInTheDocument();
    await user.keyboard(' ');
    expect(await screen.findByText('12 steps folded into 1 row')).toBeInTheDocument();
    expect(
      await screen.findByText(/^18 × SELECT stock, open, each in a row of its own/),
    ).toBeInTheDocument();
    await user.keyboard('{ArrowDown}');
    expect(await screen.findByText(/: SELECT stock, /)).toBeInTheDocument();
    await user.keyboard(' ');
    expect(await screen.findByText('30 steps folded into 2 rows')).toBeInTheDocument();
    expect(await screen.findByText(/^18 × SELECT stock, folded\./)).toBeInTheDocument();
    // Two before the page is rendered: open, and folded again.
    act(() => {
      for (let k = 0; k < 2; k++)
        rows.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(await screen.findByText('30 steps folded into 2 rows')).toBeInTheDocument();
  });

  it('a long name of an attribute can break where its words end, and is never cut', async () => {
    const { user } = renderApp(page(9));
    await sentence();
    const sheet = await openFromTable(user, 'GET /basket', 0);
    const key = await within(sheet).findByText('http.request.method_original');
    expect(key.querySelectorAll('wbr')).toHaveLength(3);
    expect(within(sheet).getByText('http.request.method')).toBeInTheDocument();
  });

  it('lanes and rows are a choice for any trace, kept in the address', async () => {
    const { user, router } = renderApp(page(1));
    await sentence();
    await user.click(screen.getByRole('button', { name: /: change what the lanes are$/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: 'one row for each step' }));
    expect(await screen.findByRole('button', rowsSplit)).toBeVisible();
    expect(locationOf(router)).toContain('split=rows');
    // What splits the trace still says who held it, and gives the colour.
    expect(await sentence()).toHaveTextContent(/^made-up-fraud held this request/);
    expect(screen.getByRole('list', { name: 'The colour is the service.name' })).toBeVisible();
    await user.click(screen.getByRole('button', rowsSplit));
    await user.click(await screen.findByRole('menuitemradio', { name: /^name of the step/ }));
    expect(await screen.findByRole('button', { name: /^\d+ name of the step:/ })).toBeVisible();
  });

  it('with more values than colours the line names no colour as what it isn’t', async () => {
    const at = (k: number) => ({ resource: { hall: `hall ${String(k)}` } });
    const root = step(null, 'root', 0, 1000, { kind: 3, ...at(0) });
    const calls = Array.from({ length: 9 }, (_, k) =>
      step(root, 'work', k * 50, k * 50 + 10 + k, { kind: 2, ...at(k + 1) }),
    );
    renderApp(`${page(1)}?split=rows`, { api: made([root, ...calls]) });
    await sentence();
    const line = screen.getByRole('list', { name: 'The colour is the hall' });
    const words = within(line)
      .getAllByRole('listitem')
      .map((x) => x.textContent);
    // Who held longest have one each; of ten values the three that held least share the last.
    expect(words).toEqual([
      'hall 0',
      'hall 4',
      'hall 5',
      'hall 6',
      'hall 7',
      'hall 8',
      'hall 9',
      'the others',
    ]);
  });
});

const made = (steps: Parameters<typeof linesOfSteps>[0]) => apiOf(textOf(linesOfSteps(steps)));
const FAILED = { status: 2 };

/** Opens the step in row `at` of the table, by the keys. */
async function openFromTable(user: ReturnType<typeof renderApp>['user'], name: string, at: number) {
  await user.click(screen.getByRole('button', { name: 'Show the steps as a table (Shift+T)' }));
  (await screen.findByRole('grid', { name: 'Steps of the trace' })).focus();
  await user.keyboard(`{Home}${'{ArrowDown}'.repeat(at)}{Enter}`);
  return screen.findByRole('complementary', { name });
}

describe('says nothing that the trace doesn’t', () => {
  const moment = () => screen.getByRole('region', { name: 'At this moment' });

  it('after the answer nobody holds: what is at work, and nobody is named', async () => {
    const { user } = renderApp(page(4), { api: made(broken()) });
    expect(await sentence()).toHaveTextContent(/^made-up-cart held this request for/);
    const sheet = await openFromTable(user, 'warm cache', 9);
    expect(within(sheet).getByText('Went on after the answer.')).toBeVisible();
    expect(within(sheet).getByText('Still running.')).toBeVisible();
    await waitFor(() => {
      expect(moment()).toHaveTextContent(/After the answer\. 2 steps at work:/);
    });
    expect(moment()).not.toHaveTextContent(/warm cache|Nothing else/);
  });

  it('names no caller of a step whose caller wasn’t received', async () => {
    const { user } = renderApp(page(4));
    await sentence();
    const sheet = await openFromTable(user, 'POST /quote', 10);
    expect(within(sheet).getByText('The step that called it wasn’t received.')).toBeVisible();
    expect(within(sheet).queryByText('Called by')).toBeNull();
  });

  it('the logs in a step’s sheet are of that step, not of who held then', async () => {
    const at = (name: string) => ({ resource: { 'service.name': name } });
    const root = step(null, 'root', 0, 60_000, { kind: 3, ...at('made-up-shop') });
    const { user, router } = renderApp(page(1), {
      api: made([
        root,
        step(root, 'stock', 0, 59_000, { kind: 2, ...at('made-up-inventory') }),
        step(root, 'prices', 20_000, 40_000, { kind: 2, ...at('made-up-pricing') }),
      ]),
    });
    await sentence();
    const sheet = await openFromTable(user, 'prices', 2);
    await user.click(await within(sheet).findByRole('button', { name: 'Logs of this moment' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/query/logql');
    });
    const search = new URLSearchParams(router.state.location.search);
    expect(search.get('q')).toMatch(/^\{service_name="made-up-pricing"\}/);
    expect(search.get('from')).toBe('2026-01-01T12:05:25.000Z');
  });

  it('of two steps with one id each can be opened', async () => {
    const root = step(null, 'root', 0, 100);
    const one = step(root, 'one', 10, 20);
    const { user } = renderApp(page(1), {
      api: made([root, one, { ...step(root, 'two', 30, 40), id: one.id }]),
    });
    await sentence();
    const sheet = await openFromTable(user, 'two', 2);
    expect(within(sheet).getByText('Its id is there twice.')).toBeVisible();
  });

  it('says why the request failed without being asked', async () => {
    const root = step(null, 'root', 0, 100, { ...FAILED, kind: 2, message: 'no such cart' });
    renderApp(page(1), { api: made([root, step(root, 'work', 10, 90)]) });
    expect(await screen.findByText('failed: no such cart')).toBeInTheDocument();
  });

  it('the beginning is missing: says so, and speaks of a part', async () => {
    const top = step(null, 'POST /quote', 0, 200, { parent: 'f'.repeat(16), kind: 2 });
    renderApp(page(1), { api: made([top, step(top, 'read', 10, 190, { kind: 3 })]) });
    expect(await sentence()).toHaveTextContent(
      'read held this part of a trace for 180 ms of 200 ms.',
    );
    expect(screen.getByText('the beginning of this trace wasn’t received')).toBeInTheDocument();
    expect(screen.queryByText('ended without an error')).toBeNull();
  });

  it('its own time isn’t said where steps below it weren’t sent', async () => {
    const root = step(null, 'root', 0, 100);
    const steps = [root, step(root, 'walk', 10, 90, { hidden: 40 })];
    const path = { span: [0, 1, 0], from: [0, 10e6, 90e6], to: [10e6, 90e6, 100e6] };
    const { user } = renderApp(page(1), { api: apiOf(textOf(linesOfSteps(steps, { path }))) });
    await sentence();
    const sheet = await openFromTable(user, 'walk', 1);
    expect(
      within(sheet).getByText('Own work or wait. Not known: 40 steps below it aren’t shown.'),
    ).toBeVisible();
    expect(within(sheet).getByText('–')).toBeVisible();
  });

  it('a lane of many values isn’t the one who held', async () => {
    const root = step(null, 'root', 0, 1000, { kind: 3, resource: { pod: 'top' } });
    const steps = Array.from({ length: 60 }, (_, k) =>
      step(root, 'work', k * 16, k * 16 + 16, { kind: 2, resource: { pod: `p${String(k)}` } }),
    );
    renderApp(`${page(1)}?split=resource.pod`, { api: made([root, ...steps]) });
    expect(await sentence()).toHaveTextContent(/^work held this trace for 608 ms of 1\.00 s\./);
  });

  it('a link leads to a trace only if it is the id of one', async () => {
    const good = ['a'.repeat(32), 'b'.repeat(16)] as const;
    const links = [good, ['../..', 'b'.repeat(16)], ['c'.repeat(32), '1?x=1']] as const;
    const root = step(null, 'root', 0, 100, { links });
    const { user } = renderApp(page(1), { api: made([root]) });
    await sentence();
    const sheet = await openFromTable(user, 'root', 0);
    expect(await within(sheet).findByText('Trace ../..')).toBeInTheDocument();
    expect(
      within(sheet)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual([`/t/demo/query/traceql/trace/${good[0]}?step=${good[1]}`]);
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

  it('read again without success: the old one stays, and answers as before', async () => {
    const root = step(null, 'root', 0, null, { kind: 2 });
    const own = { ...step(root, 'work', 5, null), attrs: { pool: 'features' } };
    let refuse = false;
    const api = apiOf('', {
      trace: (_t, _i, _a, on) => {
        if (refuse) return Promise.reject(new ApiError('network', 'gone'));
        for (const c of chunksOf(textOf(linesOfSteps([root, own])))) on(c);
        return Promise.resolve();
      },
    });
    const { user } = renderApp(page(1), { api });
    refuse = false;
    await user.click(await screen.findByRole('button', { name: 'Read again' }));
    refuse = true;
    await user.click(await screen.findByRole('button', { name: 'Read again' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The connection broke off.');
    // Another split is worked out, and a step not opened before has its attributes.
    await user.click(screen.getByRole('button', { name: /: change what the rows are$/ }));
    await user.click(await screen.findByRole('menuitemradio', { name: /name of the step/ }));
    const sheet = await openFromTable(user, 'root', 0);
    expect(await within(sheet).findAllByText('None')).toHaveLength(2);
    await user.keyboard('{Escape}');
    await user.keyboard('{Shift>}T{/Shift}');
    expect(await openFromTable(user, 'work', 1)).toBeVisible();
    expect(await screen.findByText('features')).toBeInTheDocument();
    expect(traceWorkers.filter((w) => !w.ended)).toHaveLength(1);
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

  it('still running: can be read again', async () => {
    const root = step(null, 'root', 0, null, { kind: 2 });
    const { user } = renderApp(page(1), { api: made([root, step(root, 'work', 5, null)]) });
    expect(await screen.findByText(/^still running/)).toBeInTheDocument();
    const read = traceWorkers.length;
    await user.click(screen.getByRole('button', { name: 'Read again' }));
    await waitFor(() => {
      expect(traceWorkers.length).toBe(read + 1);
    });
    // The one before ends once the new one is there.
    await waitFor(() => {
      expect(traceWorkers.map((w) => w.ended)).toEqual([
        ...traceWorkers.slice(1).map(() => true),
        false,
      ]);
    });
  });

  it('while it is read again the button stays, says so, and keeps the focus', async () => {
    const root = step(null, 'root', 0, null, { kind: 2 });
    let end: () => void = () => undefined;
    let slow = false;
    const api = apiOf('', {
      trace: async (_t, _i, _a, on) => {
        if (slow)
          await new Promise<void>((done) => {
            end = done;
          });
        for (const c of chunksOf(textOf(linesOfSteps([root])))) on(c);
      },
    });
    const { user } = renderApp(page(1), { api });
    const button = await screen.findByRole('button', { name: 'Read again' });
    slow = true;
    button.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => {
      expect(button).toHaveAccessibleName('Reading…');
    });
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    const read = traceWorkers.length;
    await user.keyboard('{Enter}');
    expect(traceWorkers).toHaveLength(read);
    act(() => {
      end();
    });
    await waitFor(() => {
      expect(button).toHaveAccessibleName('Read again');
    });
    expect(button).toHaveFocus();
  });

  it.each([
    [
      'busy' as const,
      { reason: 'read_places', retryAfter: '5' },
      'Too many traces are being read right now. Try again in 5 seconds.',
    ],
    [
      'busy' as const,
      { reason: 'large_read_places', retryAfter: '10' },
      'Too many large traces are being read right now. Try again in 10 seconds.',
    ],
    [
      'tooBroad' as const,
      undefined,
      'This trace can’t be shown: it is longer than 104 days, or one of its times is wrong.',
    ],
  ])('%s %o: in words', async (kind, hint, words) => {
    const message = 'it is longer than 104 days, or one of its times is wrong';
    const error = new ApiError(kind, message, hint === undefined ? {} : { detail: { hint } });
    renderApp(page(1), { api: apiOf(() => Promise.reject(error)) });
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it('a trace none of whose steps can be used, and what the server says of odd ones', async () => {
    const message =
      "the trace can't be shown: none of its steps, 3 in all, has a usable id and a beginning";
    const none = new ApiError('tooBroad', message);
    const { view } = renderApp(page(1), { api: apiOf(() => Promise.reject(none)) });
    expect(
      await screen.findByText(
        'This trace can’t be shown: none of its steps, 3 in all, has a usable id and a beginning.',
      ),
    ).toBeInTheDocument();
    view.unmount();
    const text = '1 step ends before it begins, and is shown without a length';
    const lines = linesOfSteps([step(null, 'root', 0, 10)]).map((l) =>
      l.t === 'end' ? { ...l, completeness: { truncated: false, warnings: [text], infos: [] } } : l,
    );
    renderApp(page(1), { api: apiOf(textOf(lines)) });
    // Nothing was left out, so that isn't said.
    expect(await screen.findByText(text)).toBeInTheDocument();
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
