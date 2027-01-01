/**
 * `unit:traces-find-page` (SRF-040, SRF-084, SRF-085, T09-023): the page that finds traces, on the stub. Every task by controls
 * gives the exact text; the picture, the list and the traces are of that query; and each part stands by itself when another one
 * is late or fails.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../test/editorDom';
import { StubApi } from '../../../api/StubApi';
import type { TracesApi } from '../../../api/traces';
import { ApiError } from '../../../api/types';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp } from '../../../test/renderApp';

const TIME = 'from=2026-11-18T13:35:00.000Z&to=2026-11-18T14:35:00.000Z&refresh=off';
const page = (more = ''): string => `/t/demo/query/traceql?${TIME}${more}`;
const q = (text: string): string => `&q=${encodeURIComponent(text)}`;

beforeEach(() => {
  localStorage.clear();
  installResizeObserver();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** The stub, with some of its answers replaced. */
function apiWith(also: (own: TracesApi) => Partial<TracesApi>): StubApi {
  const api = new StubApi();
  const all = api.traces.bind(api);
  vi.spyOn(api, 'traces').mockImplementation(async () => {
    const own = await all();
    return { ...own, ...also(own) };
  });
  return api;
}

async function open(more = '', api?: StubApi) {
  const app = renderApp(page(more), api === undefined ? {} : { api });
  await screen.findByRole('region', { name: 'What to find' });
  act(() => {
    resizeAll(1000, 400);
  });
  const query = () =>
    new URLSearchParams(app.router.state.location.search).get('q') ?? '{ nestedSetParent < 0 }';
  return { ...app, query };
}

const list = () => within(screen.getByRole('region', { name: /^How each/ }));
const picture = () => within(screen.getByRole('region', { name: /by time and duration$/ }));
const traces = () => within(screen.getByRole('region', { name: /^Traces/ }));
const chips = () => [...document.querySelectorAll('[data-chip]')].map((c) => c.textContent);

describe('unit:traces-find-page', () => {
  it('opens on requests by duration, how each value does, and the traces, without a name of its own', async () => {
    await open();
    expect(await screen.findByText('900 requests')).toBeInTheDocument();
    expect(chips()).toEqual(['first step of a request']);
    expect(await screen.findByText('4 need a look')).toBeInTheDocument();
    expect(list().getByText('As usual')).toBeInTheDocument();
    const [worst] = list().getAllByRole('button', { pressed: false });
    expect(worst).toHaveTextContent('made-up-fraud');
    expect(worst).toHaveTextContent(/27 % failed/);
    expect(worst).toHaveTextContent(/× usual/);
    expect(await traces().findByText('50 most recent, sorted by duration')).toBeInTheDocument();
    const rows = traces().getAllByRole('link');
    expect(rows).toHaveLength(50);
    expect(rows[0]?.getAttribute('href')).toMatch(
      /^\/t\/demo\/query\/traceql\/trace\/[0-9a-f]{32}\?from=.*&to=.*&at=\d+$/,
    );
    // The attribute's own name stands there, nothing that the page would call it by.
    expect(screen.getByRole('main').textContent).not.toMatch(/\bservices?\b(?!\.name)/i);
    expect(document.body.textContent).not.toMatch(/not built/i);
  });

  it('a place, failed only, the slowest: four presses to the slowest failed request of one place', async () => {
    const { user, query, router } = await open();
    await user.click(await list().findByRole('button', { name: /^made-up-fraud/ }));
    expect(query()).toBe('{ resource.service.name = "made-up-fraud" }');
    await user.click(screen.getByRole('button', { name: 'Failed only' }));
    expect(query()).toBe('{ resource.service.name = "made-up-fraud" && status = error }');
    expect(chips()).toEqual(['service.name is made-up-fraud', 'failed']);
    expect(await traces().findAllByText('9 steps found')).toHaveLength(50);
    await user.click(await traces().findByRole('button', { name: 'Show the slowest' }));
    await waitFor(() => {
      expect(router.state.location.search).toContain('sel=');
    });
    const all = await traces().findByText(/^all \d+, the slowest first$/);
    expect(all).toBeInTheDocument();
    await user.click(traces().getAllByRole('link')[0] ?? document.body);
    expect(router.state.location.pathname).toMatch(/\/query\/traceql\/trace\/[0-9a-f]{32}$/);
  });

  it('the value that is chosen stays among the others; another takes its place, and once more takes it out', async () => {
    const { user, query, router } = await open(q('{ resource.service.name = "made-up-fraud" }'));
    const chosen = await list().findByRole('button', { pressed: true });
    expect(chosen).toHaveTextContent('made-up-fraud');
    await user.click(list().getByRole('button', { name: /^made-up-cart/ }));
    expect(query()).toBe('{ resource.service.name = "made-up-cart" }');
    await user.click(await list().findByRole('button', { name: /^made-up-cart/, pressed: true }));
    expect(router.state.location.search).not.toContain('q=');
    expect(chips()).toEqual(['first step of a request']);
  });

  it('makes a condition from the box: a value of the first step, one inside, two, none of them, and out again', async () => {
    const { user, query } = await open();
    await user.click(screen.getByRole('button', { name: 'Add a condition' }));
    const box = within(await screen.findByRole('dialog', { name: 'Add a condition' }));
    await user.click(await box.findByRole('button', { name: 'cloud.region' }));
    // How many first steps have it.
    await user.click(await box.findByRole('button', { name: 'eu-west, 300 steps' }));
    expect(query()).toBe('{ nestedSetParent < 0 && resource.cloud.region = "eu-west" }');
    await user.click(await box.findByRole('button', { name: /^us-east/ }));
    expect(query()).toBe(
      '{ nestedSetParent < 0 && (resource.cloud.region = "eu-west" || resource.cloud.region = "us-east") }',
    );
    await user.click(box.getByRole('radio', { name: 'is not' }));
    expect(query()).toBe(
      '{ nestedSetParent < 0 && (resource.cloud.region != "eu-west" && resource.cloud.region != "us-east") }',
    );
    await user.click(box.getByRole('radio', { name: 'is there' }));
    expect(query()).toBe('{ nestedSetParent < 0 && resource.cloud.region != nil }');
    await user.click(box.getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await user.click(screen.getByRole('button', { name: 'Take out: has cloud.region' }));
    expect(query()).toBe('{ nestedSetParent < 0 }');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(query()).toBe('{ nestedSetParent < 0 && resource.cloud.region != nil }');
  });

  it('a value that only steps inside have is asked of them, and not of the first step', async () => {
    const { user, query } = await open();
    await user.click(screen.getByRole('button', { name: 'Add a condition' }));
    const box = within(await screen.findByRole('dialog', { name: 'Add a condition' }));
    await user.click(await box.findByRole('button', { name: 'service.name' }));
    await user.click(await box.findByRole('button', { name: /^made-up-orders, [\d,]+ inside$/ }));
    expect(query()).toBe('{ resource.service.name = "made-up-orders" }');
  });

  it('durations by a press or typed, a text inside, and another step of the same request', async () => {
    const { user, query } = await open();
    await user.click(screen.getByRole('button', { name: 'Add a condition' }));
    let box = within(await screen.findByRole('dialog', { name: 'Add a condition' }));
    await user.click(await box.findByRole('button', { name: 'duration' }));
    await user.click(box.getByRole('button', { name: '2s' }));
    expect(query()).toBe('{ nestedSetParent < 0 && duration > 2s }');
    await user.type(box.getByRole('textbox', { name: 'Under' }), 'soon');
    await user.click(box.getByRole('button', { name: 'Apply' }));
    expect(box.getByRole('alert')).toHaveTextContent('“soon” is no such value.');
    await user.clear(box.getByRole('textbox', { name: 'Under' }));
    await user.type(box.getByRole('textbox', { name: 'Under' }), '3.5 s{Enter}');
    expect(query()).toBe('{ nestedSetParent < 0 && duration > 2s && duration < 3.5s }');
    await user.click(box.getByRole('radio', { name: 'Another step of the same request' }));
    await user.click(box.getByRole('button', { name: 'name' }));
    await user.click(box.getByRole('radio', { name: 'contains' }));
    await user.type(box.getByRole('textbox', { name: 'Text that it contains' }), 'fraud{Enter}');
    expect(query()).toBe(
      '{ nestedSetParent < 0 && duration > 2s && duration < 3.5s } && { name =~ "(?s).*fraud.*" }',
    );
    await user.click(box.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText('and in the same request a step with')).toBeInTheDocument();
    // The numbers are of a search then, and the list says why it isn't there.
    expect(list().getByText('This list can’t be counted over two steps.')).toBeInTheDocument();
    expect(await picture().findByText(/by time and duration of the whole request/)).toBeVisible();
    expect(await traces().findByText(/^all \d+, the slowest first$/)).toBeInTheDocument();
    // A chip opens the box on its own condition.
    await user.click(screen.getByRole('button', { name: /^Change: duration over 2s/ }));
    box = within(await screen.findByRole('dialog', { name: 'Change the condition' }));
    expect(box.getByRole('textbox', { name: 'Over' })).toHaveValue('2s');
  });

  it('the box takes words, a field with a value, and an id', async () => {
    const { user, query, router } = await open();
    const box = screen.getByRole('textbox', { name: /^Find by words/ });
    await user.type(box, 'checkout{Enter}');
    expect(query()).toBe('{ nestedSetParent < 0 && name =~ "(?s).*checkout.*" }');
    expect(box).toHaveValue('');
    await user.type(box, 'cloud.region:eu-west{Enter}');
    expect(query()).toContain('resource.cloud.region = "eu-west"');
    await user.type(box, '7ace0000000000000000000000000001{Enter}');
    expect(locationOf(router)).toContain('/traceql/trace/7ace0000000000000000000000000001?');
  });

  it('selects by the keys, adds the durations to the query, and Escape drops it', async () => {
    const { user, query, router } = await open();
    await screen.findByText('900 requests');
    const canvas = picture().getByRole('application');
    canvas.focus();
    await user.keyboard('s{ArrowUp}{ArrowRight}{Enter}');
    expect(router.state.location.search).toContain('sel=');
    expect(await screen.findByRole('region', { name: 'Traces in the selection' })).toBeVisible();
    expect(picture().getByText(/^\d+ of 900 requests$/)).toBeInTheDocument();
    canvas.focus();
    await user.keyboard('{Escape}');
    expect(router.state.location.search).not.toContain('sel=');
    await user.keyboard('s{Enter}');
    await user.click(await picture().findByRole('button', { name: 'Add duration to the query' }));
    expect(query()).toMatch(
      /^\{ nestedSetParent < 0 && duration > [\d.]+m?s && duration <= [\d.]+m?s \}$/,
    );
    expect(router.state.location.search).not.toContain('sel=');
  });

  it('has its numbers as a table', async () => {
    const { user } = await open();
    await screen.findByText('900 requests');
    await user.keyboard('{Shift>}T{/Shift}');
    const table = await screen.findByRole('grid', { name: 'Requests by time and duration' });
    expect(within(table).getByRole('columnheader', { name: 'All' })).toBeInTheDocument();
    await user.keyboard('{Shift>}T{/Shift}');
    expect(picture().getByRole('application')).toBeInTheDocument();
  });

  it('what the list is by is chosen from the data, changed there, in the address, and remembered', async () => {
    const { user, router } = await open();
    await user.click(
      await screen.findByRole('button', { name: 'List by service.name: change it' }),
    );
    const box = within(await screen.findByRole('dialog', { name: 'What the list is by' }));
    expect(await box.findByText('8 values')).toBeInTheDocument();
    await user.click(box.getByRole('button', { name: 'cloud.region' }));
    expect(router.state.location.search).toContain('by=resource.cloud.region');
    expect(await list().findByRole('button', { name: /^eu-west/ })).toBeInTheDocument();
    expect(localStorage.getItem('pulsus-dash.traceSplit')).toBe('resource.cloud.region');
  });

  it('a remembered choice that tells nothing apart here gives way to what the data says', async () => {
    localStorage.setItem('pulsus-dash.traceSplit', 'resource.hall');
    await open();
    expect(
      await screen.findByRole('button', { name: 'List by service.name: change it' }),
    ).toBeInTheDocument();
  });

  it('nothing but names in the steps: the list is by them', async () => {
    const none = { truncated: false, warnings: [], infos: [] };
    await open(
      '',
      apiWith(() => ({
        splits: () => Promise.resolve({ items: [], traces: 0, completeness: none }),
        tags: () => Promise.resolve({ tags: [], completeness: none }),
      })),
    );
    expect(
      await screen.findByRole('button', { name: 'List by name of the step: change it' }),
    ).toBeInTheDocument();
    expect(await list().findByRole('button', { name: /^SELECT stock/ })).toBeInTheDocument();
  });

  it('each part stands by itself: a list that fails and a split that never comes keep nothing else waiting', async () => {
    let fails = true;
    const { user } = await open(
      '&by=resource.service.name',
      apiWith((own) => ({
        splits: () => new Promise(() => undefined),
        tags: () => Promise.reject(new ApiError('unavailable', 'gone')),
        groups: (...a) =>
          fails ? Promise.reject(new ApiError('timeout', 'late')) : own.groups(...a),
      })),
    );
    expect(await screen.findByText('900 requests')).toBeInTheDocument();
    expect(await traces().findAllByRole('link')).toHaveLength(50);
    const trouble = within(await list().findByRole('alert'));
    expect(trouble.getByText('The list couldn’t be read.')).toBeInTheDocument();
    fails = false;
    await user.click(trouble.getByRole('button', { name: 'Try again' }));
    expect(await list().findByRole('button', { name: /^made-up-fraud/ })).toBeInTheDocument();
  });

  it('the day before orders the list anew only when the pointer is elsewhere', async () => {
    let come: () => void = () => undefined;
    const late = new Promise<void>((resolve) => (come = resolve));
    const { user } = await open(
      '',
      apiWith((own) => ({
        groups: async (tenant, req, signal) => {
          if (req.to < Date.UTC(2026, 10, 18, 13)) await late;
          return own.groups(tenant, req, signal);
        },
      })),
    );
    expect(await list().findByText('Comparing with the day before…')).toBeInTheDocument();
    await user.hover(list().getByRole('button', { name: /^made-up-cart/ }));
    await act(async () => {
      come();
      await late;
    });
    await screen.findByText('900 requests');
    expect(list().queryByText('4 need a look')).toBeNull();
    await user.hover(picture().getByRole('application'));
    expect(await list().findByText('4 need a look')).toBeInTheDocument();
  });

  it('a day before that was not counted whole compares nothing, and a list cut short says so', async () => {
    await open(
      '',
      apiWith((own) => ({
        groups: async (tenant, req, signal) => ({
          ...(await own.groups(tenant, req, signal)),
          completeness: {
            truncated: true,
            warnings: ['the source stopped early'],
            infos: ['2 steps without a usable id were left out'],
          },
        }),
      })),
    );
    expect(await list().findByText(/^The day before couldn’t be read/)).toBeInTheDocument();
    expect(list().queryByText(/usual$/i)).toBeNull();
    expect(
      list().getByText(
        'Not all could be counted: the source stopped early; 2 steps without a usable id were left out.',
      ),
    ).toBeInTheDocument();
  });

  it('a search that stopped early says so above its traces, not that there are more', async () => {
    await open(
      '',
      apiWith((own) => ({
        range: async (tenant, req, signal) => ({
          ...(await own.range(tenant, req, signal)),
          completeness: {
            truncated: true,
            warnings: ['the source stopped early'],
            infos: ['there are more'],
          },
        }),
      })),
    );
    expect(await traces().findByText('The source stopped early.')).toBeInTheDocument();
    expect(
      await picture().findByText(
        /Not all could be read: the source stopped early; there are more\.$/,
      ),
    ).toBeInTheDocument();
  });

  it('without a day before nothing is called usual', async () => {
    await open(
      '',
      apiWith((own) => ({
        groups: async (tenant, req, signal) =>
          req.to < Date.UTC(2026, 10, 18, 13)
            ? { rows: [], completeness: { truncated: false, warnings: [], infos: [] } }
            : own.groups(tenant, req, signal),
      })),
    );
    expect(await list().findByText('No day before to compare with.')).toBeInTheDocument();
    expect(list().getByText('1 needs a look')).toBeInTheDocument();
    expect(list().queryByText(/usual/i)).toBeNull();
  });

  it('a query that the source refuses is said once, where it is wrong', async () => {
    const refuse = () =>
      Promise.reject(new ApiError('queryInvalid', 'no such field', { detail: { position: 2 } }));
    await open(
      q('{ nam = "a" }'),
      apiWith(() => ({ range: refuse, groups: refuse })),
    );
    const said = await screen.findAllByText(/no such field/);
    expect(said).toHaveLength(1);
    expect(screen.getByRole('region', { name: 'What to find' })).toContainElement(said[0] ?? null);
  });

  it('the server’s reasons about counting have words', async () => {
    const e = new ApiError('queryInvalid', 'x', {
      fields: [{ pointer: '/query', messageKey: 'traces.by_hand' }],
    });
    await open(
      '',
      apiWith(() => ({ groups: () => Promise.reject(e) })),
    );
    expect(
      await screen.findByText(/chooses its steps in a way that can be found, but not counted/),
    ).toBeInTheDocument();
    expect(screen.getByText('900 requests')).toBeInTheDocument();
  });

  it('what nothing fits is said, and a long time waits until somebody asks', async () => {
    const { user } = await open(q('{ name = "nobody" }'));
    expect(await screen.findByText('Nothing fits these conditions in this time.')).toBeVisible();
    expect(await screen.findByText('No trace fits these conditions in this time.')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(await screen.findByText('900 requests')).toBeInTheDocument();
  });

  it('over 7 days the list is counted when it is asked for', async () => {
    const api = new StubApi();
    const { user } = renderApp(
      '/t/demo/query/traceql?from=2026-11-10T00:00:00.000Z&to=2026-11-18T14:00:00.000Z&refresh=off&by=resource.cloud.region',
      { api },
    );
    await user.click(await screen.findByRole('button', { name: 'Count them' }));
    expect(await list().findByRole('button', { name: /^eu-west/ })).toBeInTheDocument();
  });

  it('typed text runs with Run; what follows the braces is said to be left out', async () => {
    await open(q('{ status = error } | rate()'));
    expect(
      await screen.findByText(/What follows them, \| rate\(\), isn’t shown/),
    ).toBeInTheDocument();
    expect(await screen.findByText(/^[\d,]+ steps$/)).toBeInTheDocument();
  });
});
