/** Alerts › History (#792 §4.1): it never says what the stored data doesn't prove. */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertEvent, type StubEvents } from '../../../api/stub/events';
import { StubApi } from '../../../api/StubApi';
import { ApiError, type AlertEvent, type AlertEventPage } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../../test/renderApp';
import { comeBack } from '../../../test/routingKit';

const MIN = 60_000;
const ago = (min: number): number => T - min * MIN;
const id = (n: number): string => String(n).padStart(32, '0');
const ev = (n: number, min: number, over: Partial<AlertEvent> = {}): AlertEvent =>
  alertEvent(ago(min), { instance: id(n), labels: { pod: `pod-${String(n)}` }, ...over });

beforeEach(() => {
  installResizeObserver();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.scrollTo(0, 0);
});

const HISTORY = '/t/demo/alerts/history';
const RANGE = 'from=now-6h&to=now&refresh=off';

async function open(
  events: readonly AlertEvent[],
  head: Parameters<StubEvents['reset']>[1] = {},
  query = RANGE,
  before: (e: StubEvents, api: StubApi) => void = () => undefined,
) {
  const api = new StubApi(undefined, () => T);
  const stub = await api.events();
  stub.reset([...events], head);
  before(stub, api);
  return { ...renderApp(`${HISTORY}?${query}`, { api }), api, stub };
}
const grid = () => screen.findByRole('grid', { name: 'Alert history' });
const rows = async (): Promise<HTMLElement[]> => [
  ...(await grid()).querySelectorAll<HTMLElement>('[data-event]'),
];
const podOf = (r: HTMLElement): string =>
  /^pod=(.*)$/m.exec(r.querySelector('[data-labels]')?.getAttribute('title') ?? '')?.[1] ?? '';
const row = async (n: number): Promise<HTMLElement> => {
  const r = (await rows()).find((x) => podOf(x) === `pod-${String(n)}`);
  if (r === undefined) throw new Error(`no row of pod-${String(n)}`);
  return r;
};
const order = async (): Promise<string[]> => (await rows()).map(podOf);
const main = (): HTMLElement => screen.getByRole('main');

describe('the page', () => {
  it('is the first under Alerts in the menu', async () => {
    const s = await open([ev(1, 5)]);
    await grid();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    const links = within(nav)
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(
      links.slice(links.indexOf('TraceQL traces') + 1, links.indexOf('Contact points') + 1),
    ).toEqual(['History', 'Rules', 'Silences', 'Routing', 'Contact points']);
    const link = within(nav).getByRole('link', { name: 'History' });
    expect(link.getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('heading', { level: 1, name: 'History' })).toBeTruthy();
    await s.user.click(within(nav).getByRole('link', { name: 'Rules' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('/alerts/rules');
    });
  });

  it('names what ended each alert, and calls only a recovery resolved (review 1 finding 2)', async () => {
    const end = ago(10);
    await open([
      ev(1, 20),
      ev(2, 21, { end, endedBy: 'resolved' }),
      ev(3, 22, { end, endedBy: 'normal' }),
      ev(4, 23, { end, endedBy: 'nodata' }),
      ev(5, 24, { end, endedBy: 'error' }),
      ev(6, 25, { end, endedBy: 'paused' }),
      ev(7, 26, { end, endedBy: 'ruleDeleted', rule: { uid: 'x', title: 'Gone', deleted: true } }),
      ev(8, 27, { end, endedBy: 'pending' }),
      ev(9, 28, { state: 'nodata' }),
      ev(10, 29, { state: 'nodata', end, endedBy: 'normal' }),
      ev(11, 30, { state: 'error', end, endedBy: 'paused' }),
    ]);
    const state = async (n: number): Promise<string> =>
      ((await row(n)).querySelector('[data-state]')?.textContent ?? '').trim();
    expect(await state(1)).toBe('●Firing');
    expect(await state(2)).toBe('✓Resolved 12:53');
    expect(await state(3)).toBe('Data stopped 12:53');
    expect(await state(4)).toBe('Became No data 12:53');
    expect(await state(5)).toBe('Became Error 12:53');
    expect(await state(6)).toBe('Rule paused 12:53');
    expect(await state(7)).toBe('Rule deleted 12:53');
    expect(await state(8)).toBe('Back to pending 12:53');
    expect(await state(9)).toBe('⊘No data');
    expect(await state(10)).toBe('⊘No data to 12:53');
    expect(await state(11)).toMatch(/^✖Error to 12:53.*Rule paused/);
    for (const n of [3, 4, 5, 6, 7, 8]) expect((await row(n)).textContent).not.toContain('✓');
  });

  it('shows the time, the length, the severity, the labels that differ first, and the ack', async () => {
    const labels = (pod: string) => ({ app: 'shop', cluster: 'c1', env: 'prod', pod, zone: 'a' });
    await open([
      ev(1, 19, { severity: 'SEV1', labels: labels('pod-1'), ackedAt: ago(12), silenced: true }),
      ev(2, 200, { labels: labels('pod-2'), end: ago(75), endedBy: 'resolved' }),
      ev(3, 60 * 24 * 40, {
        startsBefore: true,
        end: ago(300),
        endedBy: 'resolved',
        labels: { pod: 'pod-3' },
      }),
    ]);
    const [a, b, c] = await rows();
    expect(a?.textContent).toMatch(/12:44.*19 min.*Checkout p99 latency.*SEV1/);
    expect(a?.textContent).toContain('pod=pod-1');
    expect(a?.textContent).toContain('2 more');
    expect(a?.textContent).toContain('12:51');
    expect(a?.textContent).toContain('Silenced');
    expect(b?.textContent).toMatch(/09:43.*2 h 5 min/);
    expect(within(b as HTMLElement).getByText('Not acknowledged')).toBeTruthy();
    // An unknown start is a bound, never a time.
    expect(c?.textContent).toMatch(/Before 10 Oct 2026.*over/);
  });

  it('several rules in the address: the alerts of all of them, each with its chip (#793)', async () => {
    const of = (uid: string) => ({ rule: { uid, title: `Rule ${uid}`, deleted: false } });
    const s = await open([ev(1, 5, of('a')), ev(2, 6, of('b')), ev(3, 7, of('c'))], {}, `${RANGE}&rule=a&rule=b`); // prettier-ignore
    expect(await order()).toEqual(['pod-1', 'pod-2']);
    await s.user.click(screen.getByRole('button', { name: 'Remove filter Rule: Rule a' }));
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-2']);
    });
    expect(locationOf(s.router)).toMatch(/&rule=b$/);
  });

  it('leads to the page of each alert, of a deleted rule too, and back to its row', async () => {
    const gone = { uid: 'x', title: 'Gone', deleted: true };
    const s = await open([
      ev(1, 19),
      ev(2, 50, { end: ago(45), endedBy: 'ruleDeleted', rule: gone }),
    ]);
    const href = async (n: number) =>
      within(await row(n))
        .getByRole('link')
        .getAttribute('href');
    expect(await href(1)).toBe(`/t/demo/alerts/history/checkout-p99/${id(1)}/${String(ago(19))}`);
    expect(await href(2)).toBe(`/t/demo/alerts/history/x/${id(2)}/${String(ago(50))}`);
    expect((await row(2)).textContent).toContain('Deleted rule');
    (await row(2)).focus();
    await s.user.keyboard('{Enter}');
    await s.user.click(await screen.findByRole('button', { name: 'Back to the list' }));
    await waitFor(async () => {
      expect(document.activeElement).toBe(await row(2));
    });
  });

  it('sets off what began before the range, and the hours without alerting', async () => {
    await open([ev(1, 30), ev(2, 300, { end: ago(200), endedBy: 'resolved' }), ev(3, 60 * 30)], {
      gaps: [{ from: ago(63 + 60), to: ago(63) }],
    });
    const text = (await grid()).textContent;
    const places = [
      'pod-1',
      'Alerting did not run 11:00–12:00',
      'pod-2',
      'Began before this range',
      'pod-3',
    ];
    const at = places.map((p) => text.indexOf(p));
    expect(at).toEqual([...at].sort((x, y) => x - y));
    expect(at[0]).toBeGreaterThanOrEqual(0);
  });

  it('counts what fires now, and Show them lists it, up to now', async () => {
    const s = await open(
      [ev(1, 30), ev(2, 300, { end: ago(200), endedBy: 'resolved' })],
      {},
      'from=now-6h&to=now-10m&refresh=off&severity=SEV2',
    );
    await grid();
    expect(main().textContent).toContain('1 firing now');
    await s.user.click(screen.getByRole('button', { name: 'Show them' }));
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-1']);
    });
    expect(locationOf(s.router)).toMatch(/to=now&/);
    expect(locationOf(s.router)).toContain('state=firing');
    expect(locationOf(s.router)).not.toContain('severity');
  });
});

describe('an empty list', () => {
  const only = async (head: Partial<AlertEventPage>, says: RegExp): Promise<void> => {
    await open([], head);
    expect(await screen.findByText(says)).toBeTruthy();
    expect(screen.queryByText(/^No alerts from/)).toBeNull();
    cleanup();
  };

  it('says No alerts only when that is proven', async () => {
    await open([]);
    expect(await screen.findByText('No alerts from 07:03 to 13:03')).toBeTruthy();
    cleanup();
    await only({ historyFrom: ago(100) }, /History is kept from 11:23/);
    await only({ gapsKnownFrom: ago(100) }, /Before 11:23 it isn’t known whether alerting ran/);
    await only({ gaps: [{ from: ago(123), to: ago(63) }] }, /Alerting did not run 11:00–12:00/);
    await only({ staleSince: ago(14) }, /Alerting has not run since 12:49\.$/);
    await only({ overdue: 1 }, /^1 rule is overdue for a check, so its alerts may be missing/);
    await only({ overdue: 3 }, /^3 rules are overdue for a check, so their alerts may be missing/);
    await only({ noRules: true }, /No alert rules are running, so gaps aren’t known/);
    await only({ beforeCapped: true }, /More alerts began before this range/);
  });

  it('a failed first read is a failure, with Retry', async () => {
    const s = await open([ev(1, 5)], {}, RANGE, (e) => {
      e.failure = new ApiError('unavailable', 'down');
    });
    expect(await screen.findByText('The alert history could not be loaded.')).toBeTruthy();
    expect(screen.queryByText(/No alerts/)).toBeNull();
    s.stub.failure = null;
    await s.user.click(within(main()).getByRole('button', { name: 'Retry' }));
    expect(await order()).toEqual(['pod-1']);
    expect(screen.queryByText('The alert history could not be loaded.')).toBeNull();
  });
});

describe('what isn’t known beside the rows (code review r1 findings 3 and 4)', () => {
  it.each([
    [{ historyFrom: ago(100) }, 'History is kept from 11:23.'],
    [{ gapsKnownFrom: ago(100) }, 'Before 11:23 it isn’t known whether alerting ran.'],
    [{ noRules: true }, 'No alert rules are running, so gaps aren’t known.'],
    [{ overdue: 1 }, '1 rule is overdue for a check, so its alerts may be missing.'],
  ])('%o', async (head, says) => {
    await open([ev(1, 5)], head);
    expect(await order()).toEqual(['pod-1']);
    expect(main().textContent).toContain(says);
  });

  it('the end of the history is said at the end of the list only', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ev(i + 1, i + 1));
    const s = await open(many, { historyFrom: ago(100) });
    await grid();
    expect(main().textContent).not.toContain('History is kept from');
    await s.user.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => {
      expect(main().textContent).toContain('History is kept from 11:23.');
    });
  });
});

describe('the range', () => {
  it('today from the calendar ends now, live (code review r1 finding 5)', async () => {
    const s = await open(
      [ev(1, 5)],
      {},
      'from=2026-11-19T00:00:00.000Z&to=2026-11-20T00:00:00.000Z&refresh=off',
    );
    expect(await order()).toEqual(['pod-1']);
    expect(s.stub.asked[0]).not.toHaveProperty('to');
  });

  it('Last 24 hours is offered for an empty shorter range', async () => {
    const s = await open([ev(1, 60 * 20, { end: ago(60 * 19), endedBy: 'resolved' })]);
    await s.user.click(await screen.findByRole('button', { name: 'Last 24 hours' }));
    expect(await order()).toEqual(['pod-1']);
    expect(locationOf(s.router)).toContain('from=now-24h&to=now');
    s.stub.reset([]);
    comeBack();
    cleanup();
    await open([], {}, 'from=now-24h&to=now&refresh=off');
    await screen.findByText(/^No alerts from/);
    expect(screen.queryByRole('button', { name: 'Last 24 hours' })).toBeNull();
  });
});

describe('searching', () => {
  const many = Array.from({ length: 60 }, (_, i) => ev(i + 1, i + 1));

  it('goes on by itself for five pages, then says how far it looked', async () => {
    const s = await open(many, {}, `${RANGE}&q=pod-60`, (e) => {
      e.budget = 5;
    });
    expect(await screen.findByText('No match back to 12:33')).toBeTruthy();
    expect(s.stub.asked).toHaveLength(6);
    expect(screen.queryByText(/No alerts/)).toBeNull();
    await s.user.click(screen.getByRole('button', { name: 'Keep searching' }));
    expect(await order()).toEqual(['pod-60']);
    expect(screen.queryByText(/No match back/)).toBeNull();
  });

  it('stops on Stop, and Keep searching goes on from there', async () => {
    let let5: (() => void) | null = null;
    const s = await open(many, {}, `${RANGE}&q=none`, (e, api) => {
      e.budget = 5;
      const real = api.listAlertEvents.bind(api);
      vi.spyOn(api, 'listAlertEvents').mockImplementation(async (q, prior, signal) => {
        if (e.asked.length >= 7) {
          await new Promise<void>((go, no) => {
            let5 = go;
            signal?.addEventListener('abort', () => {
              no(new DOMException('stopped', 'AbortError'));
            });
          });
        }
        return real(q, prior, signal);
      });
    });
    await s.user.click(await screen.findByRole('button', { name: 'Keep searching' }));
    await waitFor(() => {
      expect(let5).not.toBeNull();
    });
    expect(screen.getByText(/^Searching… back to 12:28/)).toBeTruthy();
    await s.user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(await screen.findByText('No match back to 12:28')).toBeTruthy();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it('Show more adds the next page and goes at the end', async () => {
    const s = await open(many);
    expect(await rows()).toHaveLength(50);
    await s.user.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(async () => {
      expect(await rows()).toHaveLength(60);
    });
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });
});

it('starting afresh gives up a search below the old rows', async () => {
  let release: () => void = () => undefined;
  const old = Array.from({ length: 60 }, (_, i) => ev(i + 1, 100 + i));
  const s = await open(old, {}, RANGE, (_e, api) => {
    const real = api.listAlertEvents.bind(api);
    vi.spyOn(api, 'listAlertEvents').mockImplementation(async (q, prior) => {
      if (q.cursor !== undefined) await new Promise<void>((go) => (release = go));
      return real(q, prior);
    });
  });
  await grid();
  await s.user.click(screen.getByRole('button', { name: 'Show more' }));
  s.stub.events = [...Array.from({ length: 55 }, (_, i) => ev(i + 100, i + 1)), ...old];
  comeBack();
  expect(await screen.findByText('50+ new alerts')).toBeTruthy();
  await s.user.click(screen.getByRole('button', { name: 'Show' }));
  release();
  await new Promise((go) => setTimeout(go, 20));
  expect(await rows()).toHaveLength(50);
  expect((await order())[49]).toBe('pod-149');
  await s.user.click(screen.getByRole('button', { name: 'Show more' }));
  release();
  await waitFor(async () => {
    expect((await order()).slice(49, 52)).toEqual(['pod-149', 'pod-150', 'pod-151']);
  });
});

describe('filters', () => {
  it('are in the address, and are asked for', async () => {
    const s = await open([ev(1, 5, { severity: 'SEV1' }), ev(2, 6)], {}, `${RANGE}&state=firing`);
    await grid();
    expect(screen.getByRole('radio', { name: 'Firing' }).getAttribute('aria-checked')).toBe('true');
    await s.user.click(screen.getByRole('radio', { name: 'All' }));
    await waitFor(() => {
      expect(locationOf(s.router)).not.toContain('state=');
    });
    await s.user.click(screen.getByRole('button', { name: /Severity/ }));
    await s.user.click(await screen.findByRole('option', { name: /SEV1/ }));
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-1']);
    });
    await s.user.click(screen.getByRole('button', { name: 'Label' }));
    await s.user.type(await screen.findByRole('combobox', { name: 'Label name' }), 'pod');
    await s.user.type(screen.getByRole('combobox', { name: 'Value' }), 'pod-9');
    await s.user.click(screen.getByRole('button', { name: 'Add filter' }));
    await waitFor(() => {
      expect(decodeURIComponent(locationOf(s.router))).toContain('label=pod=pod-9');
    });
    expect(
      await screen.findByText('No alerts match these filters from 07:03 to 13:03'),
    ).toBeTruthy();
    expect(s.stub.asked.at(-1)).toMatchObject({ severity: ['SEV1'], labels: ['pod=pod-9'] });
    await s.user.click(screen.getByRole('button', { name: 'Remove filter pod=pod-9' }));
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-1']);
    });
    await s.user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-1', 'pod-2']);
    });
  });

  it('a rule is picked by its title', async () => {
    const s = await open([ev(1, 5)], {}, RANGE, (_e, api) => {
      vi.spyOn(api, 'listAlertRules').mockResolvedValue({
        items: [
          { uid: 'disk', title: 'Disk full' },
          { uid: 'checkout-p99', title: 'Checkout p99 latency' },
        ],
      } as unknown as Awaited<ReturnType<typeof api.listAlertRules>>);
    });
    await grid();
    await s.user.click(screen.getByRole('button', { name: 'Rule' }));
    await s.user.type(await screen.findByRole('combobox', { name: 'Rule' }), 'check');
    await s.user.click(await screen.findByRole('option', { name: 'Checkout p99 latency' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('rule=checkout-p99');
    });
    expect(await screen.findByTitle('Rule: Checkout p99 latency')).toBeTruthy();
    expect(s.stub.asked.at(-1)).toMatchObject({ rule: ['checkout-p99'] });
  });

  it('search is focused by /, and goes to the address a moment after typing', async () => {
    const s = await open([ev(1, 5), ev(2, 6)]);
    await grid();
    await s.user.keyboard('/');
    const box = screen.getByRole('searchbox', { name: 'Search alerts' });
    expect(document.activeElement).toBe(box);
    await s.user.type(box, 'pod-2');
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-2']);
    });
    expect(locationOf(s.router)).toContain('q=pod-2');
    expect(document.activeElement).toBe(box);
  });

  it('Interrupted says what it is, to a screen reader too', async () => {
    await open([ev(1, 5)]);
    await grid();
    const option = screen.getByRole('radio', { name: 'Interrupted' });
    const hint = document.getElementById(option.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe(
      'Ended without resolving: no data, an error, back to pending, a pause or a deleted rule',
    );
  });

  it('a late answer to the filters before is dropped', async () => {
    let late: () => void = () => undefined;
    const s = await open([ev(1, 5), ev(2, 6, { state: 'nodata' })], {}, RANGE, (_e, api) => {
      const real = api.listAlertEvents.bind(api);
      vi.spyOn(api, 'listAlertEvents').mockImplementation(async (q, prior) => {
        // It answers although it was given up.
        if (q.state?.[0] === 'firing') await new Promise<void>((go) => (late = go));
        return real(q, prior);
      });
    });
    await grid();
    await s.user.click(screen.getByRole('radio', { name: 'Firing' }));
    await s.user.click(screen.getByRole('radio', { name: 'No data' }));
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-2']);
    });
    late();
    await new Promise((go) => setTimeout(go, 20));
    expect(await order()).toEqual(['pod-2']);
  });
});

describe('live', () => {
  it('reads every 5 s, and shows new alerts at the top', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const s = await open([ev(1, 5)]);
    expect(await order()).toEqual(['pod-1']);
    const n = s.stub.asked.length;
    s.stub.events = [ev(2, 1), ...s.stub.events];
    await vi.advanceTimersByTimeAsync(5_100);
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-2', 'pod-1']);
    });
    expect(s.stub.asked.length).toBe(n + 1);
    // `from` stays where it was, and `to` stays open.
    expect(s.stub.asked.at(-1)).toEqual(s.stub.asked[0]);
    expect(s.stub.asked[0]?.to).toBeUndefined();
  });

  it('does not read a range that has ended again', async () => {
    vi.useFakeTimers({
      shouldAdvanceTime: true,
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const s = await open([ev(1, 65)], {}, 'from=now-6h&to=now-1h&refresh=off');
    expect(await order()).toEqual(['pod-1']);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.stub.asked).toHaveLength(1);
  });

  it('keeps the focus and holds new alerts while a row has it (764 r2)', async () => {
    const s = await open([ev(1, 5), ev(2, 6)]);
    const second = await row(2);
    second.focus();
    s.stub.events = [ev(3, 1), ev(4, 2), ...s.stub.events];
    comeBack();
    expect(await screen.findByText('2 new alerts')).toBeTruthy();
    expect(await order()).toEqual(['pod-1', 'pod-2']);
    expect(document.activeElement).toBe(await row(2));
    await s.user.click(screen.getByRole('button', { name: 'Show' }));
    expect(await order()).toEqual(['pod-3', 'pod-4', 'pod-1', 'pod-2']);
    expect(screen.queryByText('2 new alerts')).toBeNull();
  });

  it('updates a row where it is, and mutes one that matches no more', async () => {
    const s = await open([ev(1, 5), ev(2, 6)], {}, `${RANGE}&state=firing`);
    expect(await order()).toEqual(['pod-1', 'pod-2']);
    s.stub.events = [ev(1, 5, { end: ago(1), endedBy: 'resolved' }), ev(2, 6, { ackedAt: ago(1) })];
    comeBack();
    expect(await screen.findByText('No longer matches these filters')).toBeTruthy();
    expect(await order()).toEqual(['pod-1', 'pod-2']);
    expect((await row(1)).textContent).toContain('No longer matches');
    expect((await row(1)).querySelector('[data-state]')?.textContent).toBe('Was firing');
    // How long it went on isn't known.
    expect((await row(1)).textContent).not.toContain('5 min');
    expect((await row(2)).textContent).toContain('13:02');
  });

  it('keeps the rows when a refresh fails, and says since when', async () => {
    const s = await open([ev(1, 5)]);
    expect(await order()).toEqual(['pod-1']);
    s.stub.failure = new ApiError('unavailable', 'down');
    comeBack();
    expect(await screen.findByText('Not updated since 13:03')).toBeTruthy();
    expect(await order()).toEqual(['pod-1']);
    expect(main().textContent).toContain('1 firing when last checked, 13:03');
    s.stub.failure = null;
    await s.user.click(within(main()).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(screen.queryByText('Not updated since 13:03')).toBeNull();
    });
  });

  it('a running alert far down is told its end too', async () => {
    const many = Array.from({ length: 55 }, (_, i) =>
      ev(i + 1, i + 1, i === 54 ? {} : { end: ago(i), endedBy: 'resolved' }),
    );
    const s = await open(many);
    await grid();
    await s.user.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(async () => {
      expect((await row(55)).textContent).toContain('Firing');
    });
    s.stub.events = many.map((e, i) => (i === 54 ? { ...e, end: ago(0), endedBy: 'paused' } : e));
    for (let i = 0; i < 3; i += 1) {
      const n = s.stub.asked.length;
      comeBack();
      await waitFor(() => {
        expect(s.stub.asked.length).toBeGreaterThan(n);
      });
      await new Promise((go) => setTimeout(go, 10));
    }
    await waitFor(async () => {
      expect((await row(55)).textContent).toContain('Rule paused');
    });
  });

  it('forward to rows told by a later request still takes new answers (code review r1 finding 6)', async () => {
    const s = await open([ev(1, 5), ev(2, 6)]);
    await grid();
    await s.router.navigate(`${HISTORY}?${RANGE}&state=firing`);
    await waitFor(() => {
      expect(s.stub.asked.at(-1)?.state).toEqual(['firing']);
    });
    for (let i = 0; i < 8; i += 1) {
      comeBack();
      await new Promise((go) => setTimeout(go, 5));
    }
    await s.router.navigate(`/t/demo/alerts/rules?${RANGE}`);
    await waitFor(() => {
      expect(screen.queryByRole('grid', { name: 'Alert history' })).toBeNull();
    });
    await s.router.navigate(-2);
    await grid();
    s.stub.events = [ev(1, 5, { end: ago(1), endedBy: 'resolved' }), ev(2, 6)];
    await s.router.navigate(1);
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: 'Firing' }).getAttribute('aria-checked')).toBe(
        'true',
      );
    });
    comeBack();
    await waitFor(async () => {
      expect((await row(1)).textContent).toContain('No longer matches');
    });
  });

  it('says that alerting stopped, and what fired then', async () => {
    await open([ev(1, 30)], { staleSince: ago(14) });
    await grid();
    expect(main().textContent).toContain('Alerting has not run since 12:49');
    expect(main().textContent).toContain('1 firing when last checked, 12:49');
    // It began 30 min ago, and is known to have run for 16.
    expect((await row(1)).textContent).toContain('16 min');
  });
});

describe('after a deep search (code review r2 findings 1 and 2)', () => {
  const many = Array.from({ length: 60 }, (_, i) => ev(i + 1, i + 5));
  const deep = async () => {
    const s = await open(many, {}, `${RANGE}&q=pod-60`, (e) => {
      e.budget = 5;
    });
    await s.user.click(await screen.findByRole('button', { name: 'Keep searching' }));
    expect(await order()).toEqual(['pod-60']);
    return s;
  };

  it('a new match joins the one that was found', async () => {
    const s = await deep();
    s.stub.events = [ev(600, 0.2), ...s.stub.events];
    comeBack();
    await waitFor(async () => {
      expect(await order()).toEqual(['pod-600', 'pod-60']);
    });
    expect(main().textContent).not.toContain('Newer alerts may match');
  });

  it('says that newer alerts may match when more came than were looked at', async () => {
    const s = await deep();
    s.stub.events = [
      ...Array.from({ length: 6 }, (_, i) => ev(100 + i, 0.1 + i / 100)),
      ...s.stub.events,
    ];
    comeBack();
    expect(await screen.findByText('Newer alerts may match')).toBeTruthy();
    expect(await order()).toEqual(['pod-60']);
    await s.user.click(screen.getByRole('button', { name: 'Show' }));
    await waitFor(() => {
      expect(main().textContent).not.toContain('Newer alerts may match');
    });
  });
});

it('Show without a row to show leaves the focus alone later (code review r1 of part 2, finding 15)', async () => {
  const many = Array.from({ length: 60 }, (_, i) => ev(i + 1, i + 5));
  const s = await open(many, {}, `${RANGE}&q=pod-60`, (e) => {
    e.budget = 5;
  });
  await s.user.click(await screen.findByRole('button', { name: 'Keep searching' }));
  expect(await order()).toEqual(['pod-60']);
  s.stub.events = [
    ...Array.from({ length: 40 }, (_, i) => ev(100 + i, 0.1 + i / 100)),
    ...s.stub.events,
  ];
  comeBack();
  await s.user.click(await screen.findByRole('button', { name: 'Show' }));
  await screen.findByRole('button', { name: 'Keep searching' });
  const box = screen.getByRole('searchbox', { name: 'Search alerts' });
  await s.user.click(box);
  s.stub.events = [ev(60, 0.05), ...s.stub.events];
  comeBack();
  await grid();
  expect(document.activeElement).toBe(box);
});

describe('the labels behind +n (code review r1 finding 9)', () => {
  const labels = { a: '1', b: '2', c: '3', d: '4', e: '5' };

  it('are shown by a press, which opens nothing, and by Space', async () => {
    const s = await open([alertEvent(ago(5), { instance: id(1), labels })]);
    const [r] = await rows();
    expect(r?.querySelector('[data-labels]')?.textContent).not.toContain('d=4');
    // A screen reader is told them all.
    expect(r?.textContent).toContain('d=4');
    await s.user.click(screen.getByRole('button', { name: 'Show 2 more labels' }));
    expect(r?.querySelector('[data-labels]')?.textContent).toContain('d=4e=5');
    expect(locationOf(s.router)).toContain('/alerts/history');
    r?.focus();
    await s.user.keyboard(' ');
    expect(r?.querySelector('[data-labels]')?.textContent).not.toContain('d=4');
  });

  it('the arrows go on from the row whose button has the focus (code review r2 finding 3)', async () => {
    const s = await open([alertEvent(ago(5), { instance: id(1), labels }), ev(2, 6)]);
    await grid();
    await s.user.click(screen.getByRole('button', { name: 'Show 2 more labels' }));
    await s.user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe((await rows())[1]);
  });

  it('selecting text opens nothing (code review r2 finding 4)', async () => {
    const s = await open([ev(1, 5)]);
    const cell = (await row(1)).querySelector('[data-labels]') as HTMLElement;
    vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false } as Selection);
    await s.user.click(cell);
    await new Promise((go) => setTimeout(go, 300));
    expect(locationOf(s.router)).toContain('/alerts/history?');
  });

  it('a click beside the title still opens the alert', async () => {
    const s = await open([ev(1, 5)]);
    await s.user.click((await row(1)).querySelector('[data-labels]') as HTMLElement);
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('/alerts/history/checkout-p99/');
    });
  });
});

describe('the keyboard', () => {
  it('keeps its place when the pressed button goes (code review r1 finding 10)', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ev(i + 1, i + 1));
    const s = await open(many, {}, `${RANGE}&q=pod-60`, (e) => {
      e.budget = 5;
    });
    (await screen.findByRole('button', { name: 'Keep searching' })).focus();
    await s.user.keyboard('{Enter}');
    expect(await order()).toEqual(['pod-60']);
    await waitFor(() => {
      expect(document.activeElement).not.toBe(document.body);
    });
    expect(main().contains(document.activeElement)).toBe(true);
    cleanup();

    const t = await open([ev(1, 5)]);
    (await row(1)).focus();
    t.stub.events = [ev(2, 1), ...t.stub.events];
    comeBack();
    (await screen.findByRole('button', { name: 'Show' })).focus();
    await t.user.keyboard('{Enter}');
    await waitFor(async () => {
      expect(document.activeElement).toBe(await row(2));
    });
  });

  it('has one stop in the list; arrows, Home and End move, Enter opens', async () => {
    const s = await open([ev(1, 5), ev(2, 6), ev(3, 7)]);
    const stops = (await rows()).filter((r) => r.tabIndex === 0);
    expect(stops).toEqual([await row(1)]);
    (await row(1)).focus();
    await s.user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(await row(2));
    await s.user.keyboard('{End}');
    expect(document.activeElement).toBe(await row(3));
    await s.user.keyboard('{ArrowDown}{Home}');
    expect(document.activeElement).toBe(await row(1));
    await s.user.keyboard('{ArrowDown}{Enter}');
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('/alerts/history/checkout-p99/');
    });
  });

  it('Back brings the rows, the filters and the focused row again, then reads', async () => {
    const many = Array.from({ length: 60 }, (_, i) => ev(i + 1, i + 1));
    const s = await open(many, {}, `${RANGE}&severity=SEV2`);
    await grid();
    await s.user.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(async () => {
      expect(await rows()).toHaveLength(60);
    });
    (await row(57)).focus();
    await s.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('/alerts/history/checkout-p99/');
    });
    const n = s.stub.asked.length;
    await s.router.navigate(-1);
    await waitFor(async () => {
      expect(await rows()).toHaveLength(60);
    });
    await waitFor(async () => {
      expect(document.activeElement).toBe(await row(57));
    });
    expect(locationOf(s.router)).toContain('severity=SEV2');
    await waitFor(() => {
      expect(s.stub.asked.length).toBeGreaterThan(n);
    });
  });
});

it('a filter says its name apart from its value, and all of itself on pointing (look B, finding 1)', async () => {
  const value = 'payments-checkout-gateway-eu-west-1-production';
  const at = (q: string) => `${RANGE}&${new URLSearchParams(q).toString()}`;
  await open([ev(1, 5)], {}, at(`label=service=${value}`) + `&label=region!%3Deu`);
  const chipOf = (remove: string): HTMLElement =>
    screen.getByRole('button', { name: remove }).parentElement as HTMLElement;
  await screen.findByRole('button', { name: `Remove filter service=${value}` });
  const long = chipOf(`Remove filter service=${value}`);
  expect(long.title).toBe(`service=${value}`);
  expect(within(long).getByText('service')).toBeTruthy();
  expect(within(long).getByText(`= ${value}`)).toBeTruthy();
  expect(within(chipOf('Remove filter region!=eu')).getByText('!= eu')).toBeTruthy();
});

it('new alerts are said where nothing was, by one lasting status (look B, finding 3)', async () => {
  const s = await open([ev(1, 5), ev(2, 6)]);
  (await row(2)).focus();
  const region = screen.getByRole('region', { name: 'History' });
  const before = within(region.firstElementChild as HTMLElement).getByRole('status');
  expect(before.textContent).toBe('');
  s.stub.events = [ev(3, 1), ...s.stub.events];
  comeBack();
  await waitFor(() => {
    expect(before.textContent).toContain('1 new alert');
  });
  expect(before.isConnected).toBe(true);
});

it('without a row it still says when that was so (look B, finding 6)', async () => {
  await open([], { noRules: true });
  await screen.findByText('No alerts found, but not everything is known');
  expect(within(main()).getByText('As of 13:03')).toBeTruthy();
});
