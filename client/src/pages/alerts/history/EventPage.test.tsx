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
/** The row over the page: the way to other alerts, and what can be done. */
const row = async (): Promise<HTMLElement> =>
  (await screen.findByRole('group', { name: 'Actions for the alert' }))
    .parentElement as HTMLElement;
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

describe('the rule’s name', () => {
  const cut = (is: boolean) => {
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return is && this.tagName === 'H1' ? 500 : 0;
    });
  };
  it.each([true, false])('is in the page’s head when the header cuts it: %s', async (is) => {
    cut(is);
    await open([one(40, { end: ago(30), endedBy: 'resolved' })]);
    const name = within(await head()).getByText('Checkout p99 latency');
    await waitFor(() => {
      expect(name.hasAttribute('data-cut-above')).toBe(is);
    });
  });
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

  it('Back, pressed before the alert has its range, leads to the list all the same', async () => {
    const e = one(40, { end: ago(30), endedBy: 'resolved' });
    const s = await open([e], undefined, '/t/demo/alerts/history?from=now-6h&to=now&refresh=off');
    const list = () => screen.findByRole('grid', { name: 'Alert history' });
    const detail = await s.api.getAlertEvent({ rule: 'checkout-p99', instance: ID, at: e.at });
    let answer: () => void = () => undefined;
    vi.spyOn(s.api, 'getAlertEvent').mockReturnValue(
      new Promise((resolve) => {
        answer = () => {
          resolve(detail);
        };
      }),
    );
    await s.user.click(within(await list()).getByRole('link'));
    await screen.findByText('Reading the alert…');
    // Back is under way, and takes a moment, when the alert arrives.
    const session = await s.api.getSession();
    let go: () => void = () => undefined;
    vi.spyOn(s.queryClient, 'query').mockReturnValueOnce(
      new Promise((resolve) => {
        go = () => {
          resolve(session);
        };
      }),
    );
    act(() => {
      void s.router.navigate(-1);
    });
    expect(s.router.state.navigation.state).toBe('loading');
    act(() => {
      answer();
    });
    await head();
    act(() => {
      go();
    });
    await list();
    expect(locationOf(s.router)).toContain('/alerts/history?from=now-6h');
  });

  it('one that is over and alerted again says so first, and leads there (code review r1 finding 1)', async () => {
    const e = one(40, { end: ago(30), endedBy: 'paused' });
    const s = await open([one(20), e], (x) => {
      x.extra = { next: { at: ago(20) } };
    }, pathOf(e.at)); // prettier-ignore
    const again = await within(await head()).findByText(/It alerted again at 12:43/);
    expect(again.closest('section')?.firstElementChild?.contains(again)).toBe(true);
    s.stub.extra = {};
    await s.user.click(within(await head()).getByRole('link', { name: 'Open that alert' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain(pathOf(ago(20)));
    });
    // The address moves first, then the page is another one: a section found before that stays the old one's.
    expect(await screen.findByRole('button', { name: 'Acknowledge' })).toBeTruthy();
    expect(screen.queryByText(/It alerted again/)).toBeNull();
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
    // What has expired stays so.
    expect(screen.queryByRole('button', { name: 'Retry' }) === null).toBe(says.startsWith('Older'));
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

  it('Older and Newer keep the keyboard in the head (code review r1 finding 9)', async () => {
    const s = await open([one(19)], (e) => {
      e.extra = { previous: { at: ago(90) } };
      e.events.push(one(90, { end: ago(80), endedBy: 'resolved' }));
    });
    within(await row())
      .getByRole('link', { name: 'Older' })
      .focus();
    await s.user.keyboard('{Enter}');
    await waitFor(async () => {
      expect((await head()).querySelector('[data-state]')?.textContent).toBe('✓Resolved');
    });
    await waitFor(async () => {
      expect(document.activeElement).toBe(await head());
    });
  });

  it('Refresh reads it all again, also when it is over (code review r1 finding 10)', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })]);
    const count = (w: string) => s.stub.read.filter((x) => x === w).length;
    await waitFor(() => {
      expect([count('event'), count('messages'), count('series')]).toEqual([1, 1, 1]);
    });
    await s.user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect([count('event'), count('messages'), count('series')]).toEqual([2, 2, 2]);
    });
    // The page stood all the while.
    expect((await head()).textContent).toContain('Resolved');
  });

  it('Back to the list goes past the ranges picked since (code review r1 finding 16)', async () => {
    const e = one(40, { end: ago(30), endedBy: 'resolved' });
    const s = await open([e], undefined, '/t/demo/alerts/history?from=now-6h&to=now&refresh=off');
    const list = () => screen.findByRole('grid', { name: 'Alert history' });
    await s.user.click(within(await list()).getByRole('link'));
    await head();
    await s.user.click(screen.getByRole('radio', { name: /1h|Last 1 hour/ }));
    await s.user.click(await screen.findByRole('button', { name: 'Whole alert' }));
    await s.user.click(within(await row()).getByRole('button', { name: 'Back to the list' }));
    await list();
    expect(locationOf(s.router)).toContain('/alerts/history?from=now-6h');
  });

  it('leads to the alerts of the series beside it, and back to the list', async () => {
    const s = await open([one(19)], (e) => {
      e.extra = { previous: { at: ago(90) } };
      e.events.push(one(90, { end: ago(80), endedBy: 'resolved' }));
    });
    const h = await row();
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
    expect((await row()).textContent).toContain('Not acknowledged');
  });

  it.each([
    [{ end: ago(10), endedBy: 'resolved' as const }, 'Resolved', '✓'],
    [{ end: ago(10), endedBy: 'normal' as const }, 'Data stopped', ''],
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
    expect(within(await row()).queryByRole('button', { name: 'Acknowledge' })).toBeNull();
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
    await s.user.click(within(await row()).getByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('Acknowledged 13:03')).toBeTruthy();
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ instance: ID }), ago(19), true);
    await s.user.click(within(await row()).getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Not acknowledged')).toBeTruthy();
    expect(ack).toHaveBeenLastCalledWith(expect.anything(), ago(19), false);
  });

  it('says that the alert has changed, and reads it again', async () => {
    const s = await open([one(19)], (e) => {
      e.failures.ack = new ApiError('conflict', 'x');
    });
    const button = within(await row()).getByRole('button', { name: 'Acknowledge' });
    s.stub.events = [one(19, { end: ago(0), endedBy: 'resolved' })];
    await s.user.click(button);
    expect(await screen.findByText('The alert has changed. This is how it is now.')).toBeTruthy();
    await waitFor(async () => {
      expect((await head()).querySelector('[data-state]')?.textContent).toBe('✓Resolved');
    });
    expect(within(await row()).queryByRole('button', { name: 'Acknowledge' })).toBeNull();
  });

  it('says that it failed otherwise', async () => {
    const s = await open([one(19)], (e) => {
      e.failures.ack = new ApiError('unavailable', 'x');
    });
    await s.user.click(within(await row()).getByRole('button', { name: 'Acknowledge' }));
    expect(await screen.findByText('That didn’t work. Try again.')).toBeTruthy();
    expect((await row()).textContent).toContain('Not acknowledged');
  });

  it('has no button without the permission', async () => {
    await open([one(19)], (e) => {
      e.extra = { canAck: false };
    });
    expect((await row()).textContent).toContain('Not acknowledged');
    expect(within(await row()).queryByRole('button', { name: 'Acknowledge' })).toBeNull();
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
          message({ outcome: 'expired', skipped: 'rulePaused' }),
          message({ outcome: 'retrying', attempts: 0, waitsFor: 'rulePaused' }),
          message({ outcome: 'expired', skipped: 'newer', attempts: 1, mayHaveArrived: true }),
          message({ outcome: 'failed', attempts: 2, mayHaveArrived: true }),
        ].map((m, i) => ({ ...m, job: `job-${String(i)}` })),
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
    // Held for a paused rule, nobody tries; and a try without a known outcome may have arrived
    // (code review r1 finding 7), also when a newer message then replaced it (#840).
    expect(items[9]).toContain('Not sent: the rule stayed paused');
    expect(items[10]).toContain('Waiting: the rule is paused');
    for (const n of [11, 12]) {
      expect(items[n]).toContain('It isn’t known whether it arrived');
      expect(items[n]).not.toMatch(/Given up|Failed/);
    }
    expect(items.flatMap((x, n) => (x.includes('✖') ? [n] : []))).toEqual([4]);
  });

  it('one that is still being sent is followed to its end (code review r1 finding 4)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open([one(60, { end: ago(25), endedBy: 'resolved' })], (e) => {
      e.told = { items: [message({ outcome: 'retrying', attempts: 2 })] };
    });
    const l = await list();
    expect(await within(l).findByText('Trying to send')).toBeTruthy();
    s.stub.told = { items: [message({ finishedAt: ago(0) })] };
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(await within(l).findByText('Delivered')).toBeTruthy();
    const reads = s.stub.pages.length;
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(s.stub.pages).toHaveLength(reads);
  });

  it('the newest 20, then older ones by Show older, and only those that can change are read again (code review r1 finding 5)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const all = Array.from({ length: 95 }, (_, i) =>
      message({ job: `job-${String(i)}`, at: ago(i), finishedAt: ago(i) }),
    );
    const s = await open([one(120)], (e) => {
      e.told = { items: all };
    });
    const l = await list();
    const n = () => within(l).getAllByRole('listitem').length;
    await waitFor(() => {
      expect(n()).toBe(20);
    });
    await s.user.click(within(l).getByRole('button', { name: 'Show older' }));
    await waitFor(() => {
      expect(n()).toBe(70);
    });
    expect(s.stub.pages).toEqual(['20', '50 after job-19']);
    // A new one: the first page alone is asked for, and none of the others goes.
    s.stub.told = { items: [message({ job: 'new', at: ago(0) }), ...all] };
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    await waitFor(() => {
      expect(n()).toBe(71);
    });
    expect(s.stub.pages.slice(2)).toEqual(['20']);
    await s.user.click(within(l).getByRole('button', { name: 'Show older' }));
    await waitFor(() => {
      expect(n()).toBe(96);
    });
    expect(within(l).queryByRole('button', { name: 'Show older' })).toBeNull();
  });

  it('Refresh starts the list afresh, with one that was recorded late (code review r2 finding 1)', async () => {
    const all = Array.from({ length: 25 }, (_, i) =>
      message({ job: `job-${String(i)}`, at: ago(2 * i), finishedAt: ago(2 * i) }),
    );
    const s = await open([one(120, { end: ago(60), endedBy: 'resolved' })], (e) => {
      e.told = { items: all };
    });
    const l = await list();
    const n = () => within(l).getAllByRole('listitem').length;
    await s.user.click(await within(l).findByRole('button', { name: 'Show older' }));
    await waitFor(() => {
      expect(n()).toBe(25);
    });
    const late = message({ job: 'late', at: ago(45), contactPoint: { uid: 'l', name: 'Late one', deleted: false } }); // prettier-ignore
    s.stub.told = { items: [...all.slice(0, 23), late, ...all.slice(23)] };
    await s.user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(n()).toBe(20);
    });
    await s.user.click(within(l).getByRole('button', { name: 'Show older' }));
    expect(await within(l).findByText(/Late one/)).toBeTruthy();
    expect(n()).toBe(26);
  });

  it('No notification yet becomes the last word on an open page (code review r1 finding 13)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open([one(6, { end: ago(5), endedBy: 'resolved' })]);
    const l = await list();
    expect(await within(l).findByText('No notification yet.')).toBeTruthy();
    now = T + 6 * MIN;
    await act(() => vi.advanceTimersByTimeAsync(5_100));
    expect(await within(l).findByText(/^No notification names this alert/)).toBeTruthy();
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
    // One read after them.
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

  it('names the day of every row that needs it (code review r1 finding 8)', async () => {
    const day = 24 * 60;
    const at = (min: number, over: object) => ({
      at: ago(min),
      kind: 'state' as const,
      to: 'firing' as const,
      flagsBefore: [],
      flagsAfter: [],
      instance: ID,
      ruleVersion: 1,
      severity: 'SEV2',
      dataStatus: 'ok' as const,
      labels: {},
      ...over,
    });
    await open([one(5 * day, { end: ago(4 * day), endedBy: 'ruleDeleted' })], (s) => {
      s.extra = {
        log: [
          // Only its data changed: it isn't listed, and takes no day with it.
          at(4 * day + 60, { kind: 'flag' }),
          at(5 * day, {}),
          at(5 * day + 5, { to: 'pending' }),
        ],
      };
    });
    const items = within(await region('What happened')).getAllByRole('listitem');
    expect(items.map((x) => x.textContent)).toEqual([
      '15 Nov 2026 13:03:00Rule deleted',
      '14 Nov 2026 13:03:00Firing',
      '12:58:00Pending',
    ]);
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

  it('tells its series apart by colour (ADR-0095)', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })], (e) => {
      e.series = (p) => {
        const [first] = p.series;
        if (first === undefined) return {};
        const keys = ['11', '21', '32'].map((k) => k.padStart(16, '0'));
        return { series: keys.map((key) => ({ ...first, key, labels: { pod: key } })) };
      };
    });
    await region('Chart');
    await waitFor(() => {
      expect(spec(s)).toMatchObject({ seriesStyle: { [`${'0'.repeat(14)}21`]: { colour: 3 } } });
    });
  });

  const markers = (s: Awaited<ReturnType<typeof open>>) =>
    (s.engine.frames.at(-1)?.last('setEvents')?.[0] ?? []) as { atMs: number; title: string }[];

  it('marks a message when it arrived, not when it was made (code review r1 finding 2)', async () => {
    const s = await open([one(120)], (e) => {
      e.told = { items: [message({ at: ago(110), finishedAt: ago(20), attempts: 4 })] };
    });
    await region('Chart');
    await waitFor(() => {
      expect(markers(s).map((m) => m.atMs)).toEqual([ago(20)]);
    });
  });

  it('marks the first message and the newest, and says that there are more (code review r1 finding 6)', async () => {
    const s = await open([one(120)], (e) => {
      e.told = {
        items: Array.from({ length: 60 }, (_, i) =>
          message({ job: `job-${String(i)}`, at: ago(i), finishedAt: ago(i) }),
        ),
      };
    });
    const c = await region('Chart');
    await waitFor(() => {
      expect(markers(s)).toHaveLength(20);
    });
    expect(c.textContent).toContain('Marked: 20 of the delivered messages.');
    await s.user.click(
      within(await region('Notifications')).getByRole('button', { name: 'Show older' }),
    );
    await waitFor(() => {
      expect(markers(s).map((m) => m.atMs)).toEqual([
        ...Array.from({ length: 19 }, (_, i) => ago(i)),
        ago(59),
      ]);
    });
    expect(c.textContent).toContain('Marked: 20 of the delivered messages.');
  });

  it('says that its data is partial (code review r1 finding 3)', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })], (e) => {
      e.series = (p) => ({
        completeness: { ...p.completeness, truncated: true, warnings: ['at most 1 000 series'] },
      });
    });
    const c = await region('Chart');
    await s.user.click(await within(c).findByRole('button', { name: /^Partial data/ }));
    expect(await screen.findByText('at most 1 000 series')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Narrow' })).toBeNull();
  });

  it('draws the alert’s own series among too many, whatever its place (code review r1 finding 3)', async () => {
    const key = 'f'.repeat(16);
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })], (e) => {
      e.extra = { seriesKey: key };
      e.series = (p) => {
        const [first] = p.series;
        if (first === undefined) return {};
        return {
          series: Array.from({ length: 800 }, (_, i) => ({
            ...first,
            key: i === 777 ? key : i.toString(16).padStart(16, '0'),
          })),
        };
      };
    });
    await region('Chart');
    await waitFor(() => {
      const d = s.engine.frames.at(-1)?.last('setData')?.[0] as { series: { key: string }[] };
      expect(d.series.slice(0, 500).some((x) => x.key === key)).toBe(true);
    });
  });

  it('one failed refresh leaves it, with the failure beside it (code review r1 finding 14)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open([one(19)]);
    const c = await region('Chart');
    const drawn = () => c.querySelector('[data-chart-frame]');
    await waitFor(() => {
      expect(drawn()).not.toBeNull();
    });
    s.stub.failures.series = new ApiError('unavailable', 'x');
    now = T + MIN;
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    expect(await within(c).findByText('The newest series could not be read.')).toBeTruthy();
    expect(drawn()).not.toBeNull();
    delete s.stub.failures.series;
    await s.user.click(within(c).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(within(c).queryByText('The newest series could not be read.')).toBeNull();
    });
  });

  it('another range that fails says so, and never shows the one before (code review r2 finding 2)', async () => {
    const s = await open([one(40, { end: ago(30), endedBy: 'resolved' })]);
    const c = await region('Chart');
    const drawn = () => c.querySelector('[data-chart-frame]');
    await waitFor(() => {
      expect(drawn()).not.toBeNull();
    });
    s.stub.failures.series = new ApiError('unavailable', 'x');
    await s.user.click(screen.getByRole('radio', { name: /1h|Last 1 hour/ }));
    expect(await within(c).findByText('The chart could not be read.')).toBeTruthy();
    expect(drawn()).toBeNull();
    delete s.stub.failures.series;
    await s.user.click(within(c).getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(drawn()).not.toBeNull();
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
