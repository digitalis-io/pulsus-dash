/**
 * `unit:map-page` (SRF-085, SRF-087, T23-047): the map of calls on the stub: what it says, a box and a line with all that is known of them
 * and where they lead, by pointer and by keys; another attribute; over 60 boxes; the table; what is missing, old or failed.
 */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../test/editorDom';
import { StubApi } from '../../../api/StubApi';
import type { Calls, CallsRequest, TracesApi } from '../../../api/traces';
import { ApiError } from '../../../api/types';
import { ChartEngineContext } from '../../../engine/index';
import { fakeBoxEngine } from '../../../test/fakeBoxEngine';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { madeCalls } from '../../../test/madeCalls';
import { locationOf, renderApp } from '../../../test/renderApp';
import { sharedStart } from './words';

const BAD = 'from=2026-11-18T13:35:00.000Z&to=2026-11-18T14:35:00.000Z&refresh=off';
const page = (more = '', time = BAD) => `/t/demo/query/traceql/map?${time}${more}`;

beforeEach(() => {
  installResizeObserver();
  localStorage.clear();
});

const map = () => screen.findByRole('group', { name: /^Map of calls/ });
const sentence = () => within(screen.getByRole('main')).getByRole('heading', { level: 2 });
const box = (name: RegExp) => screen.getByRole('button', { name });
const side = () => within(screen.getByRole('complementary', { name: 'On the map' }));
const paramsOf = (r: Parameters<typeof locationOf>[0]) =>
  new URLSearchParams(locationOf(r).split('?')[1]);
/** The address moves in a transition: what follows from it comes a moment later. */
const settled = () =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 0));
  });
/** The stub with other answers. */
function apiOf(own: Partial<TracesApi>) {
  const api = new StubApi();
  const all = api.traces.bind(api);
  vi.spyOn(api, 'traces').mockImplementation(async () => ({ ...(await all()), ...own }));
  return api;
}
/** A function answers for the whole map alone: the first one (`unit:map-first`) fails, which is no failure. */
const answers = (a: Calls | ((r: CallsRequest) => Promise<Calls>)) =>
  apiOf({
    calls: (_t, r) => {
      if (typeof a !== 'function') return Promise.resolve(a);
      return r.traces < 1000 ? Promise.reject(new ApiError('timeout', 'too slow')) : a(r);
    },
  });

describe('unit:map-page', () => {
  it('says who stands out and who waits for it, in words on the boxes too', async () => {
    renderApp(page());
    await map();
    expect(sentence()).toHaveTextContent(
      'made-up-fraud fails 27 % of its calls. made-up-payments waits for it, and made-up-checkout and made-up-edge wait for made-up-payments.',
    );
    expect(box(/^made-up-fraud, 27 % failed, 18\/min$/)).toBeInTheDocument();
    expect(box(/^made-up-payments, 7\.5 × usual, 15\/min$/)).toBeInTheDocument();
    expect(box(/^made-up-cache, .*records nothing itself$/)).toBeInTheDocument();
    expect(screen.getByText('counted from 900 requests')).toBeInTheDocument();
    expect(screen.getByText('against the same time a day before')).toBeInTheDocument();
    // One that nobody is known to call is no entry.
    expect(within(await map()).getByText('No caller seen')).toBeInTheDocument();
  });

  it('a usual hour: nothing stands out', async () => {
    renderApp(page('', BAD.replaceAll('11-18', '11-17')));
    await map();
    expect(sentence()).toHaveTextContent('Nothing stands out.');
  });

  it('a press on a box: its numbers, its callers, whom it calls, its traces and its logs; and back', async () => {
    const { user, router } = renderApp(page());
    await map();
    await user.click(box(/^made-up-fraud,/));
    await settled();
    expect(paramsOf(router).get('focus')).toBe('"made-up-fraud"');
    expect(box(/^made-up-fraud, 27/)).toHaveAttribute('aria-pressed', 'true');
    const s = side();
    expect(s.getByRole('heading', { name: 'made-up-fraud' })).toBeInTheDocument();
    const rows = s.getAllByRole('row').map((r) => r.textContent);
    expect(rows).toEqual([
      'nowusual',
      'Calls18/min15/min',
      'Failed27 %0 %',
      '95 of 100 within880 ms49 ms',
    ]);
    expect(s.getByRole('button', { name: /^made-up-payments.*waited for/ })).toBeInTheDocument();
    expect(s.getByRole('button', { name: /^made-up-cache/ })).toBeInTheDocument();
    const q = (name: string) =>
      new URL(s.getByRole('link', { name }).getAttribute('href') ?? '', 'http://x').searchParams;
    expect(q('Its traces').get('q')).toBe('{ resource.service.name = "made-up-fraud" }');
    expect(q('Its traces').get('from')).toBe('2026-11-18T13:35:00.000Z');
    expect(q('Failed ones').get('q')).toBe(
      '{ resource.service.name = "made-up-fraud" && status = error }',
    );
    // What has nothing to do with it steps back.
    expect(box(/^made-up-media,/)).toHaveAttribute('data-dim');
    expect(box(/^made-up-edge,/)).not.toHaveAttribute('data-dim');
    await user.click(s.getByRole('button', { name: 'Everything on the map' }));
    await settled();
    expect(paramsOf(router).has('focus')).toBe(false);
    expect(side().getByRole('textbox', { name: 'Find on the map' })).toBeInTheDocument();
  });

  it('a line: its numbers, that the caller waited, and the requests through both', async () => {
    const { user, router } = renderApp(page('&focus="made-up-fraud"'));
    await map();
    await user.click(side().getByRole('button', { name: /^made-up-payments/ }));
    await settled();
    const s = side();
    expect(
      s.getByRole('heading', { name: 'made-up-payments calls made-up-fraud' }),
    ).toBeInTheDocument();
    expect(s.getByText('The caller waited for the answer.')).toBeInTheDocument();
    expect(paramsOf(router).get('into')).toBe('"made-up-fraud"');
    const href = s.getByRole('link', { name: 'Requests through both' }).getAttribute('href') ?? '';
    expect(new URL(href, 'http://x').searchParams.get('q')).toBe(
      '{ resource.service.name = "made-up-payments" } && { resource.service.name = "made-up-fraud" }',
    );
  });

  it('calls that only their caller sees fail are said, on the map and at the side', async () => {
    const api = answers(madeCalls({ shop: {}, bank: {} }, { 'shop>bank': { failed: 0.28 } }));
    const { user } = renderApp(page(), { api });
    await map();
    expect(sentence()).toHaveTextContent(
      '28 % of the calls from shop to bank fail, by what shop records.',
    );
    // The pointer's card has its own share of none, so it says so, too.
    fireEvent.pointerMove(box(/^bank,/), { clientX: 10, clientY: 10 });
    expect(screen.getByText('95 of 100 within').closest('div')).toHaveTextContent(
      '28 % fail for callers',
    );
    await user.click(box(/^bank, 28 % fail for callers, 1\/s$/));
    await settled();
    const why = side().getByText(/^Its callers record 28 % of these calls as failed, it 0 %/);
    // Why isn't known, so nobody is said to have answered too late.
    expect(why).toHaveTextContent(/may have given up waiting, or count an answer/);
    expect(why).not.toHaveTextContent(/too late|never/);
    expect(screen.getByText('fails for its callers, or in few calls')).toBeInTheDocument();
  });

  it('a box that may be worse off than it looks says so, and what is missing is said above', async () => {
    const api = answers({
      ...madeCalls(
        {
          shop: {},
          bank: { untold: { count: 300, failed: 0.9 } },
          lost: { value: null, recorded: false, failed: 0.9, count: 300 },
        },
        { 'shop>bank': {}, 'shop>lost': { failed: 0.9, count: 300 } },
      ),
      completeness: {
        truncated: false,
        warnings: [],
        infos: [
          "300 calls have no step of who took them, and it isn't known who was called; 270 failed",
        ],
      },
    });
    const { user } = renderApp(page(), { api });
    await map();
    expect(sentence()).toHaveTextContent(
      '90 % of the calls that nobody is known to have taken fail. Some may have been to bank.',
    );
    expect(screen.getByText(/^300 calls have no step of who took them/)).toBeInTheDocument();
    await user.click(box(/^bank, 67 % may fail, 1\/s$/));
    await settled();
    expect(
      side().getByText(/^300 more calls may have been to it, and 90 % of them failed/),
    ).toBeInTheDocument();
  });

  it('a message is only sent: nobody is said to wait for it', async () => {
    renderApp(page('&focus="made-up-orders"&into="made-up-events"'));
    await map();
    expect(side().getByText('Only sent: nobody waited for it.')).toBeInTheDocument();
  });

  it('by keys alone: along the calls, choose, back, find by name', async () => {
    const { user, router } = renderApp(page());
    await map();
    act(() => {
      box(/^made-up-fraud,/).focus();
    });
    await user.keyboard('{ArrowLeft}');
    await settled();
    expect(box(/^made-up-payments,/)).toHaveFocus();
    expect(
      await screen.findByText(
        /^made-up-payments, 15\/min, 7\.5 × usual\. Called by made-up-checkout\./,
      ),
    ).toBeInTheDocument();
    await user.keyboard('{ArrowRight}{ArrowDown}{ArrowUp}{Enter}');
    await settled();
    expect(paramsOf(router).get('focus')).toMatch(/^"made-up-/);
    await user.keyboard('{Escape}');
    await settled();
    expect(paramsOf(router).has('focus')).toBe(false);
    await user.keyboard('/');
    await settled();
    const find = side().getByRole('textbox', { name: 'Find on the map' });
    expect(find).toHaveFocus();
    await user.type(find, 'catalogue d{Enter}');
    await settled();
    expect(paramsOf(router).get('focus')).toBe('"made-up-catalogue-db"');
  });

  it('only its neighbours, and the whole map again', async () => {
    const { user, router } = renderApp(page('&focus="made-up-mail"'));
    await map();
    await user.click(side().getByRole('button', { name: 'Only its neighbours' }));
    await settled();
    expect(paramsOf(router).get('near')).toBe('1');
    expect(screen.queryByRole('button', { name: /^made-up-media,/ })).toBeNull();
    expect(box(/^made-up-orders,/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show the whole map' }));
    await settled();
    expect(box(/^made-up-media,/)).toBeInTheDocument();
  });

  it('only requests through it: the query has the condition, and a press takes it out', async () => {
    const { user, router } = renderApp(page('&focus="made-up-cart"'));
    await map();
    await user.click(side().getByRole('button', { name: 'Only requests through it' }));
    await settled();
    expect(paramsOf(router).get('q')).toBe('{ resource.service.name = "made-up-cart" }');
    const chips = within(await screen.findByRole('group', { name: 'Requests where' }));
    await user.click(chips.getByRole('button', { name: 'Take out: service.name is made-up-cart' }));
    await settled();
    expect(paramsOf(router).has('q')).toBe(false);
  });

  it('another attribute, which is remembered; nothing says "service" of its own', async () => {
    const { user, router } = renderApp(page());
    await map();
    await user.click(screen.getByRole('button', { name: /^Told apart by service\.name, 28/ }));
    await settled();
    const menu = within(await screen.findByRole('dialog', { name: 'Tell the steps apart by' }));
    await user.click(await menu.findByRole('button', { name: /^cloud\.region/ }));
    await settled();
    expect(paramsOf(router).get('by')).toBe('resource.cloud.region');
    expect(await screen.findByRole('button', { name: /^eu-north,/ })).toBeInTheDocument();
    expect(localStorage.getItem('pulsus-dash.traceShown')).toBe('resource.cloud.region');
    expect(screen.getByRole('main').textContent).not.toMatch(/service/i);
  });

  it('the attributes open ready to type in, and Enter takes the first', async () => {
    const { user, router } = renderApp(page());
    await map();
    screen.getByRole('button', { name: /^Told apart by service\.name, 28/ }).focus();
    await user.keyboard('{Enter}');
    await settled();
    await waitFor(() => {
      expect(screen.getByRole('searchbox', { name: 'Find an attribute' })).toHaveFocus();
    });
    await user.keyboard('region{Enter}');
    await settled();
    expect(paramsOf(router).get('by')).toBe('resource.cloud.region');
  });

  it('what records nothing can be named by another attribute', async () => {
    const calls = vi.fn();
    const api = new StubApi();
    const all = api.traces.bind(api);
    vi.spyOn(api, 'traces').mockImplementation(async () => {
      const t = await all();
      return {
        ...t,
        calls: (a, r, s) => {
          calls(r);
          return t.calls(a, r, s);
        },
      };
    });
    const { user, router } = renderApp(page(), { api });
    await map();
    await user.click(
      screen.getByRole('button', { name: /^What records nothing is named by server\.address/ }),
    );
    await settled();
    const menu = within(
      await screen.findByRole('dialog', { name: 'Name what records nothing by' }),
    );
    await user.click(await menu.findByRole('button', { name: /^db\.system/ }));
    await settled();
    expect(paramsOf(router).get('outside')).toBe('span.db.system');
    expect(await screen.findByRole('button', { name: /^postgresql,/ })).toBeInTheDocument();
    expect(calls).toHaveBeenLastCalledWith(
      expect.objectContaining({ outside: { scope: 'span', key: 'db.system' }, traces: 1000 }),
    );
  });

  it('the box without a name says that it isn’t known who was called', async () => {
    const { user } = renderApp(page());
    await map();
    await user.click(box(/^not recorded,/));
    await settled();
    expect(side().getByText(/their callers don’t say who it was/)).toBeInTheDocument();
    expect(side().queryByRole('link', { name: 'Its traces' })).toBeNull();
    expect(
      side().getByRole('button', { name: /^What records nothing is named by/ }),
    ).toBeInTheDocument();
  });

  it('264 pods: at most 60 boxes, a joined one opens, a pod is found and stands by itself', async () => {
    const { user } = renderApp(page('&by=resource.k8s.pod.name'));
    const m = within(await map());
    expect(m.getAllByRole('button').length).toBeLessThanOrEqual(60);
    expect(screen.getByText(/^243 joined in 19 boxes$/)).toBeInTheDocument();
    expect(sentence()).toHaveTextContent('made-up-fraud-00 fails 98 % of its calls.');
    await user.click(m.getByRole('button', { name: /^made-up-identity, 14 boxes/ }));
    await settled();
    await user.click(side().getByRole('button', { name: /^made-up-identity-03/ }));
    await settled();
    expect(m.getByRole('button', { name: /^made-up-identity-03,/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(m.getByRole('button', { name: /^made-up-identity, 13 boxes/ })).toBeInTheDocument();
  });

  it('as tables: the boxes and the calls', async () => {
    const { user, router } = renderApp(page());
    await map();
    await user.keyboard('{Shift>}T{/Shift}');
    await settled();
    // Without a layout no row is in sight: the rows are those of the export.
    expect(screen.getByRole('grid', { name: 'Boxes' })).toHaveAttribute('aria-rowcount', '29');
    await user.click(screen.getByRole('radio', { name: 'Calls' }));
    await settled();
    expect(screen.getByRole('grid', { name: 'Calls' })).toHaveAttribute('aria-rowcount', '35');
    screen.getByRole('grid', { name: 'Calls' }).focus();
    await user.keyboard('{Home}{Enter}');
    await settled();
    expect(paramsOf(router).get('into')).toBe('"made-up-stock-db"');
    await user.keyboard('{Shift>}T{/Shift}');
    await settled();
    await map();
  });

  it('says what is missing, and what there is to know of the numbers', async () => {
    renderApp(page(), {
      api: answers({
        ...madeCalls({ a: { sampled: true }, b: { sampled: true } }, { 'a>b': {} }),
        completeness: {
          truncated: true,
          warnings: ['only the 500 most frequent boxes are here, of 620'],
          infos: ['the numbers are those of the sample'],
        },
      }),
    });
    await map();
    expect(screen.getByText('Not everything is on the map.').parentElement).toHaveTextContent(
      'Only the 500 most frequent boxes are here, of 620.',
    );
    expect(screen.getByText('The numbers are those of the sample.')).toBeInTheDocument();
    expect(screen.getByText('all numbers are of these requests')).toBeInTheDocument();
  });

  it('no requests, a query that can’t be counted, and a failure, each with a way on', async () => {
    const { view } = renderApp(page(), { api: answers(madeCalls({}, {}, { traces: 0 })) });
    expect(await screen.findByText('No requests in this time')).toBeInTheDocument();
    view.unmount();
    const two = renderApp(page(`&q=${encodeURIComponent('{ name = "a" } && { name = "b" }')}`));
    expect(
      await screen.findByText('Calls can’t be counted for a query about two steps of one request.'),
    ).toBeInTheDocument();
    await two.user.click(screen.getByRole('button', { name: 'Show the map of all requests' }));
    await settled();
    await map();
    two.view.unmount();
    let n = 0;
    const api = answers((r) =>
      n++ === 0
        ? Promise.reject(new ApiError('timeout', 'too slow'))
        : new StubApi().traces().then((t) => t.calls('demo', r)),
    );
    const failed = renderApp(page(), { api });
    expect(await screen.findByText('The calls could not be counted')).toBeInTheDocument();
    await failed.user.click(screen.getByRole('button', { name: 'Try again' }));
    await settled();
    await map();
  });

  it('a refresh waits for the answer before it, moves no box, and a failed one leaves the map', async () => {
    let end: (() => void) | null = null;
    let n = 0;
    const was = madeCalls({ a: {}, b: {}, c: {} }, { 'a>b': {}, 'a>c': {} });
    const then = madeCalls({ a: {}, c: {} }, { 'a>c': {} });
    const api = answers((): Promise<Calls> => {
      n++;
      if (n === 1) return Promise.resolve(was);
      if (n === 2)
        return new Promise((done) => {
          end = () => {
            done(then);
          };
        });
      return Promise.reject(new ApiError('timeout', 'too slow'));
    });
    const { user } = renderApp(page(), { api });
    await map();
    const at = () => ['x', 'y'].map((k) => box(/^c,/).style.getPropertyValue(`--${k}`));
    const place = at();
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await settled();
    await waitFor(() => {
      expect(n).toBe(2);
    });
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await settled();
    expect(n).toBe(2);
    await act(async () => {
      end?.();
      await Promise.resolve();
    });
    // b isn't in the answer: it keeps its place, and says so.
    expect(await screen.findByRole('button', { name: 'b, not seen now' })).toBeInTheDocument();
    expect(at()).toEqual(place);
    await waitFor(() => {
      expect(n).toBe(3);
    });
    expect(
      await screen.findByText('The map could not be read anew, so it is an older one.'),
    ).toBeInTheDocument();
    expect(box(/^c,/)).toBeInTheDocument();
  });

  it('the address of a box that isn’t there says so', async () => {
    renderApp(page('&focus="made-up-nobody"'));
    await map();
    expect(
      side().getByText('made-up-nobody isn’t in the requests of this time'),
    ).toBeInTheDocument();
  });

  it('pointing at a box lights its calls and says its numbers', async () => {
    renderApp(page());
    const m = await map();
    fireEvent.pointerMove(box(/^made-up-search,/), { clientX: 10, clientY: 10 });
    expect(box(/^made-up-fraud,/)).toHaveAttribute('data-dim');
    expect(screen.getByText('95 of 100 within')).toBeInTheDocument();
    fireEvent.pointerLeave(m);
    expect(box(/^made-up-fraud,/)).not.toHaveAttribute('data-dim');
  });
});

describe('standing', () => {
  const standing = (path: string, engine = fakeBoxEngine()) => ({
    engine,
    ...renderApp(path, {
      wrapper: ({ children }) => (
        <ChartEngineContext.Provider value={engine}>{children}</ChartEngineContext.Provider>
      ),
    }),
  });
  const pose = () => screen.getByRole('radio', { name: '3D' }).getAttribute('aria-checked');

  it('the switch and T turn it, the address has it, and it opens so the next time', async () => {
    const { user, router, engine, view } = standing(page());
    await map();
    expect(engine.asked).toBe(0);
    await user.click(screen.getByRole('radio', { name: '3D' }));
    await settled();
    expect(paramsOf(router).get('view')).toBe('3d');
    expect(engine.frames).toHaveLength(1);
    const sent = engine.frames[0]?.sent[0];
    expect(sent?.frame?.id).toHaveLength(28);
    expect(sent?.spec.floors?.map((f) => f.name)).toEqual([
      'Entry',
      '1 call in',
      '2 calls in',
      '3 calls in',
      '4 calls in',
      'No caller seen',
    ]);
    view.unmount();
    const next = standing(page());
    await map();
    await settled();
    expect(pose()).toBe('true');
    expect(paramsOf(next.router).get('view')).toBe('3d');
    await next.user.keyboard('t');
    await settled();
    expect(pose()).toBe('false');
    expect(paramsOf(next.router).get('view')).toBe('2d');
  });

  it('a press on a standing box chooses it, beside them all lets go', async () => {
    const { router, engine } = standing(page('&view=3d'));
    await map();
    await settled();
    const f = engine.frames[0];
    const i = f?.sent[0]?.spec.labels.findIndex((l) => l.text === 'fraud') ?? -1;
    act(() => {
      f?.tell('box', { id: i, click: true });
    });
    await settled();
    expect(paramsOf(router).get('focus')).toBe('"made-up-fraud"');
    expect(side().getByRole('heading', { name: 'made-up-fraud' })).toBeInTheDocument();
    expect(f?.sent.at(-1)?.spec.selected).toBe(i);
    act(() => {
      f?.tell('box', { id: null, click: true });
    });
    await settled();
    expect(paramsOf(router).has('focus')).toBe(false);
  });

  it('without the engine it lies flat, whole, and says why', async () => {
    const { user, router } = standing(page(), fakeBoxEngine('no-gpu'));
    await map();
    await user.click(screen.getByRole('radio', { name: '3D' }));
    await settled();
    expect(screen.getByRole('radio', { name: '3D' })).toBeDisabled();
    expect(screen.getByText('3D needs the GPU engine')).toBeInTheDocument();
    expect(box(/^made-up-fraud,/)).toBeInTheDocument();
    // Nor does the key do anything, and what is said below the map is of the flat one.
    await user.keyboard('t');
    await settled();
    expect(paramsOf(router).get('view')).toBe('2d');
    expect(localStorage.getItem('pulsus-dash.mapView')).toBe('2d');
    expect(screen.queryByText(/^Each floor is one call further/)).toBeNull();
  });

  it('a link to the flat map is flat for who left theirs standing', async () => {
    localStorage.setItem('pulsus-dash.mapView', '3d');
    const { router } = standing(page('&view=2d'));
    await map();
    await settled();
    expect(pose()).toBe('false');
    expect(paramsOf(router).get('view')).toBe('2d');
  });

  it('with a line chosen a press on the box where it begins opens that box', async () => {
    const { router, engine } = standing(
      page('&view=3d&focus="made-up-payments"&into="made-up-fraud"'),
    );
    await map();
    await settled();
    const f = engine.frames[0];
    const id = f?.sent[0]?.spec.labels.findIndex((l) => l.text === 'payments') ?? -1;
    act(() => {
      f?.tell('box', { id, click: true });
    });
    await settled();
    expect(paramsOf(router).get('focus')).toBe('"made-up-payments"');
    expect(paramsOf(router).has('into')).toBe(false);
  });

  it('it stands up out of what is in sight, whoever turns it', async () => {
    const { user, engine } = standing(page());
    const scroller = (await map()).parentElement;
    if (scroller === null) throw new Error('nothing scrolls');
    scroller.scrollLeft = 120;
    await user.keyboard('t');
    await settled();
    const span = engine.frames[0]?.sent.at(-1)?.spec.span;
    expect(span?.x0).toBeGreaterThan(0);
    expect(
      screen.getByText(/^Each floor is .*; on the lowest are those of which no caller was seen$/),
    ).toBeInTheDocument();
  });
});

describe('unit:map-page, what is down, late, filtered or moves', () => {
  const splitsOf = (items: Awaited<ReturnType<TracesApi['splits']>>['items']) => ({
    items,
    traces: 9,
    completeness: { truncated: false, warnings: [], infos: [] },
  });
  const notice = (text: RegExp) => screen.findByText(text);

  it('without what tells the steps apart there is no map by something else, but why, and ways on', async () => {
    let isDown = true;
    const stub = await new StubApi().traces();
    const calls = vi.fn<TracesApi['calls']>((...a) => stub.calls(...a));
    const api = apiOf({
      calls,
      splits: (...a) =>
        isDown ? Promise.reject(new ApiError('timeout', 'too slow')) : stub.splits(...a),
    });
    const { user } = renderApp(page(), { api });
    expect(
      await screen.findByText('What tells these steps apart could not be read'),
    ).toBeInTheDocument();
    expect(calls).not.toHaveBeenCalled();
    // Another attribute can be chosen all the same.
    await user.click(screen.getByRole('button', { name: 'Choose an attribute' }));
    await settled();
    const menu = within(await screen.findByRole('dialog', { name: 'Tell the steps apart by' }));
    expect(await menu.findByRole('button', { name: /^cloud\.region/ })).toBeInTheDocument();
    // Out of its search, and out of it.
    await user.keyboard('{Escape}{Escape}');
    await settled();
    isDown = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await map();
    expect(sentence()).toHaveTextContent(/^■?made-up-fraud fails/);
  });

  it('a source that is busy is asked once more', async () => {
    const stub = await new StubApi().traces();
    let n = 0;
    const api = apiOf({
      splits: (...a) =>
        a[1].traces !== undefined && n++ === 0
          ? Promise.reject(new ApiError('busy', 'too many'))
          : stub.splits(...a),
    });
    renderApp(page(), { api });
    await screen.findByRole('group', { name: /^Map of calls, 28/ }, { timeout: 4000 });
    expect(n).toBe(2);
  });

  it('a filtered map: its traces are those of its requests, and what can’t be counted is off', async () => {
    const q = encodeURIComponent('{ resource.service.name = "made-up-payments" }');
    const { user, router } = renderApp(page(`&q=${q}&focus="made-up-fraud"`));
    await map();
    const text = (name: string) =>
      new URL(
        side().getByRole('link', { name }).getAttribute('href') ?? '',
        'http://x',
      ).searchParams.get('q');
    expect(text('Its traces')).toBe(
      '{ resource.service.name = "made-up-payments" } && { resource.service.name = "made-up-fraud" }',
    );
    expect(text('Failed ones')).toBe(
      '{ resource.service.name = "made-up-payments" } && { resource.service.name = "made-up-fraud" && status = error }',
    );
    await user.click(side().getByRole('button', { name: 'Only requests through it' }));
    await settled();
    expect(paramsOf(router).get('q')).toBe('{ resource.service.name = "made-up-fraud" }');
  });

  it('a map of a region: only requests through a box would be of two steps, so it is off and says why', async () => {
    const q = encodeURIComponent('{ resource.cloud.region = "eu-north" }');
    renderApp(page(`&q=${q}&focus="made-up-fraud"`));
    await map();
    expect(
      side().getByRole('button', { name: /^Only requests through it\. This map has conditions/ }),
    ).toHaveAttribute('aria-disabled', 'true');
  });

  /** 70 pods in a chain of two, by house; the reads beside them can fail. */
  function podsApi() {
    const pods = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`p${String(i)}`, {}]));
    const lines = Object.fromEntries(
      Array.from({ length: 35 }, (_, i) => [`p${String(i)}>p${String(i + 35)}`, {}]),
    );
    const down = { splits: false, groups: false };
    const asked = { splits: 0, groups: 0 };
    const house = { scope: 'resource', key: 'house' } as const;
    const api = apiOf({
      calls: () => Promise.resolve(madeCalls(pods, lines)),
      splits: () => {
        asked.splits++;
        return down.splits
          ? Promise.reject(new ApiError('timeout', 'too slow'))
          : Promise.resolve(splitsOf([{ attribute: house, values: 4, coverage: 1, score: 1 }]));
      },
      groups: () => {
        asked.groups++;
        return down.groups
          ? Promise.reject(new ApiError('timeout', 'too slow'))
          : Promise.resolve({
              rows: Object.keys(pods).map((p, i) => ({
                values: [
                  { type: 'string' as const, value: p },
                  { type: 'string' as const, value: `house-${String(i % 4)}` },
                ],
                count: 9,
                failed: 0,
                p50_ns: 1,
                p95_ns: 1,
              })),
              stopped: false,
              completeness: { truncated: false, warnings: [], infos: [] },
            });
      },
    });
    return { api, down, asked };
  }
  const shownBoxes = (m: HTMLElement) =>
    within(m)
      .getAllByRole('button')
      .map((b) => b.textContent.replace(/,.*/, ''));

  it('a refresh whose other reads fail joins the boxes as before, and asks nothing twice', async () => {
    const { api, down, asked } = podsApi();
    const { user } = renderApp(page('&by=resource.pod'), { api });
    const was = shownBoxes(await map());
    expect(was).toContain('house-0');
    const n = { ...asked };
    down.splits = down.groups = true;
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await settled();
    await settled();
    expect(shownBoxes(await map())).toEqual(was);
    expect(asked).toEqual(n);
  });

  it('what joins them fails at first: they are joined by their distance, which is said, and another try mends it', async () => {
    const { api, down } = podsApi();
    down.groups = true;
    const { user } = renderApp(page('&by=resource.pod'), { api });
    expect(shownBoxes(await map())).toContain('Entry');
    await notice(/^For some boxes it couldn’t be read what joins them/);
    down.groups = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(screen.queryByText(/couldn’t be read what joins/)).toBeNull();
    });
    expect(shownBoxes(await map())).toContain('house-0');
  });

  it('the usual rate is of as long a time as was counted, also when the time ends later than now', async () => {
    // 6 of 24 hours are over: 40 a second, then and now.
    const count = 40 * 6 * 3600;
    const api = answers(
      madeCalls({ a: { count, rate: 40, usual: { count, failed: 0, p95_ns: 10e6 } } }, {}),
    );
    renderApp(
      page('&focus="a"', 'from=2026-11-18T00:00:00.000Z&to=2026-11-19T00:00:00.000Z&refresh=off'),
      { api },
    );
    await map();
    expect(
      side()
        .getAllByRole('row')
        .map((r) => r.textContent),
    ).toContain('Calls40/s40/s');
  });

  it('a refresh doesn’t scroll back to what is chosen; choosing another one does', async () => {
    const api = answers(() => Promise.resolve(madeCalls({ a: {}, b: {} }, { 'a>b': {} })));
    const { user } = renderApp(page('&focus="b"'), { api });
    const scroller = (await map()).parentElement;
    if (scroller === null) throw new Error('nothing scrolls');
    Object.defineProperties(scroller, {
      clientWidth: { value: 200 },
      clientHeight: { value: 200 },
    });
    scroller.scrollLeft = 0;
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await settled();
    await settled();
    expect(scroller.scrollLeft).toBe(0);
    await user.click(box(/^a,/));
    await settled();
    await user.click(side().getByRole('button', { name: 'Everything on the map' }));
    await settled();
    await user.click(side().getByRole('button', { name: /^b/ }));
    await settled();
    expect(scroller.scrollLeft).toBeGreaterThan(0);
  });

  it('an attribute isn’t offered for both, as the server refuses that; an address with one for both is read', async () => {
    const calls = vi.fn();
    const stub = await new StubApi().traces();
    const api = apiOf({
      calls: (t, r, s) => {
        calls(r);
        return stub.calls(t, r, s);
      },
    });
    const { user } = renderApp(page('&by=resource.service.name&outside=span.service.name'), {
      api,
    });
    await map();
    expect(calls.mock.calls[0]?.[0]).not.toHaveProperty('outside');
    await user.click(screen.getByRole('button', { name: /^What records nothing is named by/ }));
    await settled();
    const menu = within(
      await screen.findByRole('dialog', { name: 'Name what records nothing by' }),
    );
    expect(await menu.findByRole('button', { name: /^db\.system/ })).toBeInTheDocument();
    expect(menu.queryByRole('button', { name: /^service\.name/ })).toBeNull();
  });

  it('a box that isn’t seen now can be chosen, and says so', async () => {
    let n = 0;
    const api = answers(() =>
      Promise.resolve(
        n++ === 0 ? madeCalls({ a: {}, b: {} }, { 'a>b': {} }) : madeCalls({ a: {} }, {}),
      ),
    );
    const { user } = renderApp(page(), { api });
    await map();
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await user.click(await screen.findByRole('button', { name: 'b, not seen now' }));
    await settled();
    expect(side().getByText(/^It was on the map before/)).toBeInTheDocument();
  });

  it('/ finds also while something is chosen; Enter, Escape and the way back keep the place', async () => {
    const { user, router } = renderApp(page('&focus="made-up-cart"'));
    await map();
    act(() => {
      box(/^made-up-cart,/).focus();
    });
    await user.keyboard('/');
    await settled();
    const field = () => side().getByRole('textbox', { name: 'Find on the map' });
    expect(field()).toHaveFocus();
    expect(paramsOf(router).has('focus')).toBe(false);
    const row = () => side().getByRole('button', { name: /^made-up-cart/ });
    act(() => {
      row().focus();
    });
    await user.keyboard('{Enter}');
    await settled();
    expect(side().getByRole('heading', { name: 'made-up-cart' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await settled();
    expect(paramsOf(router).has('focus')).toBe(false);
    expect(row()).toHaveFocus();
  });

  it('below a small map it says what is chosen, and leads to the facts', async () => {
    const { user } = renderApp(page('&focus="made-up-payments"'));
    await map();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    await user.click(
      screen.getByRole('button', { name: /^made-up-payments 7\.5 × usual.*Show all about it$/ }),
    );
    expect(side().getByRole('heading', { name: 'made-up-payments' })).toHaveFocus();
  });

  it('requests are said to begin where nobody calls it only if all calls are here', async () => {
    const whole = madeCalls({ a: {} }, {});
    const first = renderApp(page('&focus="a"'), { api: answers(whole) });
    await map();
    expect(side().getByText('Requests begin here')).toBeInTheDocument();
    first.view.unmount();
    renderApp(page('&focus="a"'), {
      api: answers({
        ...whole,
        completeness: { truncated: true, warnings: ['only some calls are here'], infos: [] },
      }),
    });
    await map();
    expect(side().queryByText('Requests begin here')).toBeNull();
    expect(side().getByText('Nobody on the map, but not all calls are here')).toBeInTheDocument();
  });
});

describe('what nearly all names begin with', () => {
  it.each([
    [['shop-a', 'shop-b', 'shop-c', 'shop-d', 'mail'], 'shop-'],
    [['shop.eu-a', 'shop.eu-b', 'shop.eu-c', 'shop.eu-d'], 'shop.eu-'],
    [['shop-a', 'shop-b', 'mail', 'cart'], ''],
    [['shop-a', 'shop-b', 'shop-c'], ''],
    [['a-x', 'a-y', 'a-z', 'a-w'], ''],
  ])('%j: %s', (names, start) => {
    expect(sharedStart(names)).toBe(start);
  });
});
