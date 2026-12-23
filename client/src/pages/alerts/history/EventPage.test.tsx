/** The page of one alert (#792 §4.2): it says what the stored data proves, and each read fails alone. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertEvent, type StubEvents } from '../../../api/stub/events';
import { StubApi } from '../../../api/StubApi';
import { ApiError, type AlertEvent, type AlertEventMessages } from '../../../api/types';
import { ChartEngineContext } from '../../../engine/index';
import { fakeEngine } from '../../../test/fakeEngine';
import { installResizeObserver, resizeAll } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../../test/renderApp';

const MIN = 60_000;
const ago = (min: number): number => T - min * MIN;
const ID = 'a'.repeat(32);
const one = (min: number, over: Partial<AlertEvent> = {}): AlertEvent =>
  alertEvent(ago(min), { labels: { pod: 'checkout-1', region: 'eu-west' }, ...over });
const pathOf = (at: number): string => `/t/demo/alerts/history/checkout-p99/${ID}/${String(at)}`;

let now = T;
beforeEach(() => {
  installResizeObserver();
  now = T;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function open(
  events: readonly AlertEvent[],
  set: (s: StubEvents) => void = () => undefined,
  url = pathOf(events[0]?.at ?? 0),
) {
  const api = new StubApi(undefined, () => now);
  const stub = await api.events();
  stub.reset([...events]);
  set(stub);
  const engine = fakeEngine();
  function Wrapper({ children }: { children: ReactNode }) {
    return <ChartEngineContext.Provider value={engine}>{children}</ChartEngineContext.Provider>;
  }
  const app = renderApp(url, { api, now: () => now, wrapper: Wrapper });
  return { ...app, api, stub, engine };
}
const region = (name: string) => screen.findByRole('region', { name });
const head = () => region('Checkout p99 latency');
type Message = AlertEventMessages['items'][number];
const message = (over: Partial<Message> = {}): Message => ({
  job: '11111111-1111-1111-1111-111111111111',
  at: ago(18),
  instance: ID,
  sentAs: 'firing',
  alertState: 'firing',
  startsAt: ago(19),
  reason: 'first',
  contactPoint: { uid: 'on-call', name: 'On-call', deleted: false },
  integration: { uid: 'w', kind: 'webhook' },
  routeId: 'default',
  outcome: 'delivered',
  attempts: 1,
  truncated: 0,
  ...over,
});

describe('the address', () => {
  it('takes the range of the whole alert, without a step in the history', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })]);
    await head();
    await waitFor(() => {
      expect(decodeURIComponent(locationOf(s.router))).toContain(
        `${pathOf(ago(40))}?from=2026-11-19T12:13:00.000Z&to=2026-11-19T12:43:00.000Z`,
      );
    });
    expect(s.router.state.historyAction).toBe('REPLACE');
    expect(screen.queryByRole('button', { name: 'Whole alert' })).toBeNull();
  });

  it('keeps a range that it has, and goes back to the whole alert', async () => {
    const own = 'from=2026-11-19T12:20:00.000Z&to=2026-11-19T12:25:00.000Z&refresh=off';
    const at = ago(40);
    const s = await open(
      [one(40, { end: ago(30), endedBy: 'resolved' })],
      undefined,
      `${pathOf(at)}?${own}`,
    );
    await head();
    expect(decodeURIComponent(locationOf(s.router))).toContain('12:20:00.000Z');
    await s.user.click(await screen.findByRole('button', { name: 'Whole alert' }));
    await waitFor(() => {
      expect(decodeURIComponent(locationOf(s.router))).toContain('from=2026-11-19T12:13:00.000Z');
    });
  });

  it('a running alert is followed until now', async () => {
    const s = await open([one(19)]);
    await head();
    await waitFor(() => {
      expect(locationOf(s.router)).toMatch(/to=now&refresh=off/);
    });
  });

  it.each([
    [
      'nothing there',
      new ApiError('notFound', 'x'),
      'This alert doesn’t exist, or you don’t have access.',
    ],
    [
      'past retention',
      new ApiError('notFound', 'x', {
        detail: { hint: { reason: 'history.event.outOfRetention', oldest: ago(60 * 24 * 2) } },
      }),
      'Older than the history that is kept (from 17 Nov 2026).',
    ],
    ['a failed read', new ApiError('unavailable', 'x'), 'The alert could not be read.'],
  ])('%s', async (_n, failure, says) => {
    await open([one(19)], (e) => {
      e.failures.event = failure;
    });
    expect(await screen.findByText(says)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Notifications' })).toBeNull();
  });

  it('is read again on Retry, also when it wasn’t there', async () => {
    const s = await open([one(19)], (e) => {
      e.failures.event = new ApiError('notFound', 'x');
    });
    const retry = await screen.findByRole('button', { name: 'Retry' });
    delete s.stub.failures.event;
    await s.user.click(retry);
    expect((await head()).textContent).toContain('19 min');
  });

  it('a path that names nothing is said at once', async () => {
    const s = await open([one(19)], undefined, `/t/demo/alerts/history/checkout-p99/${ID}/now`);
    expect(await screen.findByText(/^This alert doesn’t exist/)).toBeTruthy();
    expect(s.stub.read).toEqual([]);
  });

  it('leads to the alerts of the series beside it, and back to the list', async () => {
    const s = await open([one(19)], (e) => {
      e.extra = { previous: { at: ago(90) } };
      e.events.push(one(90, { end: ago(80), endedBy: 'resolved' }));
    });
    const h = await head();
    expect(within(h).queryByRole('link', { name: 'Newer' })).toBeNull();
    await s.user.click(within(h).getByRole('link', { name: 'Older' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(pathOf(ago(90)));
    });
    await waitFor(async () => {
      expect((await head()).querySelector('[data-state]')?.textContent).toBe('✓Resolved');
    });
    // In the menu, and above the page's title.
    expect(screen.getAllByRole('link', { name: 'History' })).toHaveLength(2);
  });
});

describe('the head', () => {
  it('says what began, how long it runs, and what the rule says', async () => {
    await open([one(19)], (e) => {
      e.extra = { runbookUrl: 'http://localhost/runbooks/checkout' };
    });
    const h = await head();
    const text = h.textContent;
    for (const x of [
      'Firing',
      '19 min',
      'Since 12:44',
      'SEV2',
      'Not acknowledged',
      '1.82',
      'Alerts when > 75 for 5m',
      'pod=checkout-1',
      'Checkout is slow for customers in the EU.',
      'look at its waiting requests first',
    ]) {
      expect(text).toContain(x);
    }
    expect(within(h).getByRole('link', { name: 'Runbook' }).getAttribute('href')).toBe(
      'http://localhost/runbooks/checkout',
    );
  });

  it.each([
    [{ end: ago(10), endedBy: 'resolved' as const }, 'Resolved', '✓'],
    [{ end: ago(10), endedBy: 'normal' as const }, 'Resolved', '✓'],
    [{ end: ago(10), endedBy: 'error' as const }, 'Became Error', ''],
    [{ end: ago(10), endedBy: 'paused' as const }, 'Rule paused', ''],
    [{ end: ago(10), endedBy: 'pending' as const }, 'Back to pending', ''],
  ])('only a recovery is Resolved: %o', async (over, says, glyph) => {
    await open([one(19, over)]);
    const state = (await head()).querySelector('[data-state]');
    expect(state?.textContent).toContain(says);
    expect(state?.textContent.includes('✓')).toBe(glyph === '✓');
    expect((await head()).textContent).toContain('12:44 to 12:53');
    expect((await head()).textContent).toContain('9 min');
    expect(within(await head()).queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('names the rule itself too, as a narrow header has no room for it', async () => {
    await open([one(19)]);
    expect(within(await head()).getByText('Checkout p99 latency')).toBeTruthy();
  });

  it('names what cut an error short, and says when a deletion ended it', async () => {
    await open([one(19, { state: 'error', end: ago(10), endedBy: 'ruleDeleted' })]);
    const h = await head();
    expect(h.querySelector('[data-state]')?.textContent).toBe('✖Error');
    expect(h.textContent).toContain('Rule deleted');
    // A deletion writes no row of its own.
    const items = within(await region('What happened')).getAllByRole('listitem');
    expect(items[0]?.textContent).toBe('12:53:00Rule deleted');
    cleanup();
    await open([one(19, { state: 'nodata', end: ago(10), endedBy: 'normal' })]);
    expect((await head()).textContent).not.toMatch(/Resolved|Rule/);
  });

  it('leads to the event that followed, only when it did at once', async () => {
    const over = { end: ago(10), endedBy: 'error' as const };
    await open([one(19, over)], (e) => {
      e.extra = { next: { at: ago(10) } };
    });
    const link = within(await head()).getByRole('link', { name: 'See what followed' });
    expect(link.getAttribute('href')).toBe(pathOf(ago(10)));
    cleanup();
    await open([one(19, over)], (e) => {
      e.extra = { next: { at: ago(4) } };
    });
    expect(within(await head()).queryByRole('link', { name: 'See what followed' })).toBeNull();
  });

  it('is stale only by what the server says, and lasts only until then', async () => {
    await open([one(19)], (e) => {
      e.extra = { stale: true, lastEvalAt: ago(9) };
    });
    const h = await head();
    expect(h.textContent).toContain('Firing when last checked, 12:54');
    expect(h.textContent).toContain('10 min');
    cleanup();
    await open([one(19)], (e) => {
      e.extra = { stale: false, lastEvalAt: ago(9) };
    });
    expect((await head()).textContent).not.toContain('when last checked');
  });

  it('a start past retention is a bound', async () => {
    const e = one(60 * 24 * 40, { startsBefore: true, end: ago(10), endedBy: 'resolved' });
    await open([e], undefined, pathOf(e.at));
    expect((await head()).textContent).toMatch(/over 39 d 23 h.*Before 10 Oct 2026 to 12:53/s);
  });

  it.each(['javascript:alert(1)', 'runbooks/checkout', 'data:text/html,x'])(
    'a runbook that is no web address is text: %s',
    async (url) => {
      await open([one(19)], (e) => {
        e.extra = { runbookUrl: url };
      });
      const h = await head();
      expect(within(h).queryByRole('link', { name: 'Runbook' })).toBeNull();
      expect(h.textContent).toContain(url);
    },
  );

  it('nor is one that was masked', async () => {
    await open([one(19)], (e) => {
      e.extra = { runbookUrl: 'https://runbooks.example.test/***', runbookRedacted: true };
    });
    expect(within(await head()).queryByRole('link', { name: 'Runbook' })).toBeNull();
  });
});

describe('the ack', () => {
  it('acknowledges this run, and takes it back', async () => {
    const s = await open([one(19)]);
    const ack = vi.spyOn(s.api, 'setAlertAck');
    await s.user.click(within(await head()).getByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('Acknowledged 13:03')).toBeTruthy();
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ instance: ID }), ago(19), true);
    await s.user.click(within(await head()).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Not acknowledged')).toBeTruthy();
    expect(ack).toHaveBeenLastCalledWith(expect.anything(), ago(19), false);
  });

  it('says that the alert has changed, and reads it again', async () => {
    const s = await open([one(19)], (e) => {
      e.failures.ack = new ApiError('conflict', 'x');
    });
    const button = within(await head()).getByRole('button', { name: 'Acknowledge' });
    s.stub.events = [one(19, { end: ago(0), endedBy: 'resolved' })];
    await s.user.click(button);
    expect(await screen.findByText('The alert has changed. This is how it is now.')).toBeTruthy();
    await waitFor(async () => {
      expect((await head()).querySelector('[data-state]')?.textContent).toBe('✓Resolved');
    });
    expect(within(await head()).queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('says that it failed otherwise', async () => {
    const s = await open([one(19)], (e) => {
      e.failures.ack = new ApiError('unavailable', 'x');
    });
    await s.user.click(within(await head()).getByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('That didn’t work. Try again.')).toBeTruthy();
    expect((await head()).textContent).toContain('Not acknowledged');
  });

  it('has no button without the permission', async () => {
    await open([one(19)], (e) => {
      e.extra = { canAck: false };
    });
    expect((await head()).textContent).toContain('Not acknowledged');
    expect(within(await head()).queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });
});

describe('the notifications', () => {
  const list = () => region('Notifications');
  const says = async (e: AlertEvent, told: AlertEventMessages, text: RegExp | string) => {
    await open([e], (s) => {
      s.told = told;
    });
    expect(await within(await list()).findByText(text)).toBeTruthy();
    const all = (await list()).textContent;
    cleanup();
    return all;
  };

  it('each empty wording under its own condition', async () => {
    const over = { end: ago(100), endedBy: 'resolved' as const };
    const none = { items: [] };
    await says(one(19), none, 'No notification yet.');
    await says(one(9, { end: ago(8), endedBy: 'resolved' }), none, 'No notification yet.');
    await says(one(120, over), none, /^No notification names this alert\. A message can/);
    const told = { at: ago(60), startsAt: ago(61), event: ago(61) };
    const paused = await says(
      one(19),
      { ...none, toldBefore: { ...told, cause: 'pause' } },
      /^Last told at 12:03, before the rule was paused/,
    );
    expect(paused).not.toContain('No notification');
    await says(
      one(19),
      { ...none, toldBefore: { ...told, cause: 'damping' } },
      /^Last told at 12:03, for the alert since 12:02/,
    );
  });

  it('links to the alert that people were told of', async () => {
    await open([one(19)], (s) => {
      s.told = {
        items: [],
        toldBefore: { at: ago(60), startsAt: ago(61), event: ago(61), cause: 'pause' },
      };
    });
    const link = await within(await list()).findByRole('link', { name: 'Open that alert' });
    expect(link.getAttribute('href')).toBe(pathOf(ago(61)));
  });

  it('says nothing about them before they are read, and that they could not be', async () => {
    const s = await open([one(19)], (e) => {
      e.failures.messages = new ApiError('unavailable', 'x');
    });
    const l = await list();
    expect(await within(l).findByText('The notifications could not be read.')).toBeTruthy();
    expect(l.textContent).not.toContain('No notification');
    // The rest of the page stands.
    expect((await head()).textContent).toContain('19 min');
    delete s.stub.failures.messages;
    s.stub.told = { items: [message()] };
    await s.user.click(within(l).getByRole('button', { name: 'Retry' }));
    expect(await within(l).findByText('Delivered')).toBeTruthy();
  });

  it('words each outcome, a skipped one without a cross', async () => {
    await open([one(19)], (s) => {
      s.told = {
        items: [
          message({ outcome: 'expired', skipped: 'newer' }),
          message({ outcome: 'expired', skipped: 'receiverChanged' }),
          message({ outcome: 'expired', attempts: 0 }),
          message({ outcome: 'expired', attempts: 4 }),
          message({ outcome: 'failed', attempts: 3 }),
          message({ outcome: 'retrying', attempts: 2 }),
          message({ contactPoint: { uid: 'x', name: 'Old pager', deleted: true } }),
          message({ startsAt: ago(80) }),
          message({ startsAt: ago(80), sentAs: 'resolved' }),
        ],
      };
    });
    const l = await list();
    await within(l).findAllByText('Delivered');
    const items = within(l)
      .getAllByRole('listitem')
      .map((x) => x.textContent);
    expect(items[0]).toContain('Replaced by a newer message');
    expect(items[1]).toContain('Not sent: the receiver changed');
    expect(items[2]).toMatch(/Given up: too old(?!.*tries)/);
    expect(items[3]).toMatch(/Given up: too old.*4 tries/);
    expect(items[4]).toMatch(/Failed.*3 tries/);
    expect(items[5]).toContain('Trying to send');
    expect(items[6]).toMatch(/Old pager.*Deleted contact point/);
    expect(items[7]).toContain('Sent for the alert since 11:43');
    expect(items[8]).toContain('Resolved message for the alert since 11:43');
    expect(items.map((x) => x.includes('✖'))).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it('are read again with the alert while it runs and for ten minutes after', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open([one(19)]);
    await list();
    const count = (w: string) => s.stub.read.filter((x) => x === w).length;
    await waitFor(() => {
      expect(count('messages')).toBe(1);
    });
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect([count('event'), count('messages')]).toEqual([2, 2]);
    s.stub.events = [one(19, { end: ago(0), endedBy: 'resolved' })];
    s.stub.told = { items: [message()] };
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    await waitFor(async () => {
      expect((await head()).querySelector('[data-state]')?.textContent).toBe('✓Resolved');
    });
    const events = count('event');
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect([count('event'), count('messages')]).toEqual([events, 4]);
    now = T + 11 * MIN;
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    const last = count('messages');
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(count('messages')).toBe(last);
  });
});

describe('what happened', () => {
  it('lists the rows of the run, newest first, in words', async () => {
    const row = (min: number, to: 'firing' | 'pending', before: string[], after: string[]) => ({
      at: ago(min),
      kind: 'flag' as const,
      to,
      flagsBefore: before as never[],
      flagsAfter: after as never[],
      instance: ID,
      ruleVersion: 1,
      severity: 'SEV2',
      dataStatus: 'ok' as const,
      labels: {},
    });
    await open([one(40, { end: ago(10), endedBy: 'error' })], (s) => {
      s.extra = {
        log: [
          { ...row(10, 'firing', [], []), kind: 'state', to: 'error' },
          row(20, 'firing', ['acked', 'silenced'], ['silenced']),
          row(30, 'firing', [], ['acked', 'silenced']),
          { ...row(40, 'firing', [], []), kind: 'state', value: '1.82' },
          { ...row(45, 'pending', [], []), kind: 'state', value: '1.61' },
        ],
      };
    });
    const l = await region('What happened');
    const items = within(l)
      .getAllByRole('listitem')
      .map((x) => x.textContent);
    expect(items).toHaveLength(5);
    expect(items[0]).toMatch(/12:53:00.*Became Error/);
    expect(items[1]).toMatch(/12:43:00.*Acknowledgement taken back/);
    expect(items[2]).toMatch(/12:33:00.*Acknowledged, Silenced/);
    expect(items[3]).toMatch(/12:23:00.*Firing.*1.82/);
    expect(items[4]).toMatch(/12:18:00.*Pending.*1.61/);
    expect(l.textContent).not.toContain('newest 500');
  });
});

describe('the chart', () => {
  const spec = (s: Awaited<ReturnType<typeof open>>) =>
    s.engine.frames.at(-1)?.last('setSpec')?.[0] as
      | { alerts?: { problem: readonly string[]; tint: readonly object[]; laneRows: number } }
      | undefined;

  it('draws this alert alone, with its series set off', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })]);
    await region('Chart');
    act(() => {
      resizeAll(1000, 240);
    });
    await waitFor(() => {
      expect(spec(s)?.alerts?.problem).toHaveLength(1);
    });
    expect(spec(s)?.alerts).toMatchObject({
      laneRows: 1,
      tint: [{ fromMs: ago(40), toMs: ago(30) }],
    });
  });

  it('is not asked for before the range is known, then once', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })]);
    const series = vi.spyOn(s.api, 'getAlertEventSeries');
    await region('Chart');
    await waitFor(() => {
      expect(s.stub.read.filter((x) => x === 'series')).toHaveLength(1);
    });
    for (const [, w] of series.mock.calls) expect(w).toEqual({ from: ago(50), to: ago(20) });
  });

  it('fails alone, and says when the range is too long to draw', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })], (e) => {
      e.failures.series = new ApiError('invalid', 'x', {
        fields: [{ pointer: '/from', messageKey: 'range.too_long' }],
      });
    });
    const c = await region('Chart');
    expect(await within(c).findByText(/^This range is too long to draw/)).toBeTruthy();
    expect((await head()).textContent).toContain('Resolved');
    delete s.stub.failures.series;
    await s.user.click(within(c).getByRole('button', { name: 'Show its start' }));
    await waitFor(() => {
      expect(within(c).queryByText(/^This range is too long/)).toBeNull();
    });
    expect(decodeURIComponent(locationOf(s.router))).toContain('from=2026-11-19T11:23:00.000Z');
  });
});

it('a running alert’s chart goes on with the time, and the address stays', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const s = await open([one(19)]);
  await region('Chart');
  await waitFor(() => {
    expect(s.stub.read).toContain('series');
  });
  const url = locationOf(s.router);
  const series = vi.spyOn(s.api, 'getAlertEventSeries');
  now = T + MIN;
  await act(() => vi.advanceTimersByTimeAsync(31_000));
  await waitFor(() => {
    expect(series.mock.lastCall?.[1].to).toBe(T + MIN);
  });
  expect(locationOf(s.router)).toBe(url);
});

describe('charts and rule', () => {
  it('leads to the panels and the rule at the time of the alert', async () => {
    await open([one(40, { end: ago(30), endedBy: 'resolved' })]);
    const l = await region('Charts and rule');
    const board = within(l).getByRole('link', { name: /Latency/ });
    expect(decodeURIComponent(board.getAttribute('href') ?? '')).toContain(
      '/t/demo/board/svc-overview?from=2026-11-19T12:13:00.000Z&to=2026-11-19T12:43:00.000Z',
    );
    expect(l.textContent).toContain('Service overview');
    const rule = within(l).getByRole('link', { name: 'Rule, version 1 (now 3)' });
    expect(rule.getAttribute('href')).toContain('/t/demo/alerts/rules/checkout-p99?from=');
  });

  it('a deleted rule has no page', async () => {
    const rule = { uid: 'checkout-p99', title: 'Checkout p99 latency', deleted: true };
    await open([one(40, { end: ago(30), endedBy: 'ruleDeleted', rule })], (e) => {
      e.extra = { panels: [] };
    });
    const l = await region('Charts and rule');
    expect(within(l).queryByRole('link')).toBeNull();
    expect(l.textContent).toContain('The rule was deleted.');
    expect(l.textContent).toContain('not linked to a chart');
  });
});
