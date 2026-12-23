/** Share (#794; #792 §4.6): one press copies a link that has ids and a time, and nothing else. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { alertEvent } from '../../../api/stub/events';
import { StubApi } from '../../../api/StubApi';
import type { AlertEvent } from '../../../api/types';
import { ChartEngineContext } from '../../../engine/index';
import { fakeEngine } from '../../../test/fakeEngine';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../../test/renderApp';

const MIN = 60_000;
const ID = 'a'.repeat(32);
const START = T - 40 * MIN;
const SECRET = { rule: 'Payments are down', label: 'acme-corp', value: '98.25' };
const EVENT = alertEvent(START, {
  rule: { uid: 'pay-1', title: SECRET.rule, deleted: false },
  labels: { customer: SECRET.label },
  value: SECRET.value,
  end: START + 10 * MIN,
  endedBy: 'resolved',
});
const PATH = `/t/demo/alerts/history/pay-1/${ID}/${String(START)}`;
const LIST = '/t/demo/alerts/history?from=now-6h&to=now&refresh=off';

let writeText = vi.fn<(s: string) => Promise<void>>();
let now = T;
beforeEach(() => {
  installResizeObserver();
  now = T;
  writeText = vi.fn<(s: string) => Promise<void>>(() => Promise.resolve());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

async function open(url: string, o: { clipboard?: boolean; events?: AlertEvent[] } = {}) {
  const api = new StubApi(undefined, () => now);
  (await api.events()).reset(o.events ?? [EVENT]);
  const engine = fakeEngine();
  function Wrapper({ children }: { children: ReactNode }) {
    return <ChartEngineContext.Provider value={engine}>{children}</ChartEngineContext.Provider>;
  }
  const app = renderApp(url, { api, now: () => now, wrapper: Wrapper });
  Reflect.deleteProperty(navigator, 'clipboard');
  if (o.clipboard !== false) {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  }
  return { ...app, api };
}
const row = async (): Promise<HTMLElement> =>
  waitFor(() => {
    const r = document.querySelector<HTMLElement>('[data-event]');
    if (r === null) throw new Error('no row');
    return r;
  });
const copied = (): string => writeText.mock.calls.at(-1)?.[0] ?? '';
const announced = (): string =>
  screen
    .getAllByRole('status')
    .map((s) => s.textContent)
    .join('|');

describe('the link of one alert', () => {
  it('is the same from its row and from its page, with ids and a time only', async () => {
    const list = await open(LIST);
    await list.user.click(
      within(await row()).getByRole('button', { name: `Share ${SECRET.rule}` }),
    );
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const fromRow = copied();
    expect(locationOf(list.router)).toBe(LIST); // the press is not one on the row
    cleanup();

    // Whatever the page's range is, and whichever time inside the alert its own address names.
    const inside = PATH.replace(String(START), String(START + 3 * MIN));
    const page = await open(`${inside}?from=now-6h&to=now&refresh=off`);
    await page.user.click(await screen.findByRole('button', { name: 'Share' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2);
    });
    expect(copied()).toBe(fromRow);
    expect(fromRow).toBe(window.location.origin + PATH);
    for (const s of Object.values(SECRET)) expect(decodeURIComponent(fromRow)).not.toContain(s);
  });

  it('opens the alert with fixed times, also after it fired again', async () => {
    const again = alertEvent(START + 20 * MIN, { rule: EVENT.rule });
    const s = await open(PATH, { events: [again, EVENT] });
    await screen.findByText('Resolved', { selector: '[data-state] *' });
    await waitFor(() => {
      expect(locationOf(s.router)).toMatch(
        /from=2026-11-19T12%3A13%3A00\.000Z&to=2026-11-19T12%3A43%3A00\.000Z/,
      );
    });
  });

  it('says that it was copied, to everyone, and is ready again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open(LIST);
    const button = within(await row()).getByRole('button', { name: /^Share/ });
    expect(button.dataset['copied']).toBeUndefined();
    fireEvent.click(button);
    await waitFor(() => {
      expect(button.dataset['copied']).toBe('');
    });
    expect(within(await row()).getByText('Link copied')).toBeTruthy();
    expect(announced()).toContain('Link copied');
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    await waitFor(() => {
      expect(button.dataset['copied']).toBeUndefined();
    });
    expect(screen.queryByText('Link copied')).toBeNull();
  });

  it('by keyboard: right from the row to Share, Enter, and left back to the row', async () => {
    const s = await open(LIST);
    const r = await row();
    act(() => {
      r.focus();
    });
    await s.user.keyboard('{ArrowRight}');
    const button = within(r).getByRole('button', { name: /^Share/ });
    expect(document.activeElement).toBe(button);
    await s.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(copied()).toBe(window.location.origin + PATH);
    });
    expect(locationOf(s.router)).toBe(LIST);
    expect(document.activeElement).toBe(button);
    await s.user.keyboard('{ArrowLeft}');
    expect(document.activeElement).toBe(r);
    // The list stays one stop of Tab.
    expect(button.tabIndex).toBe(-1);
  });

  it.each([
    ['without a clipboard', false],
    ['when the browser refuses it', true],
  ])('%s shows the link, selected', async (_, clipboard) => {
    writeText.mockImplementation(() => Promise.reject(new Error('denied')));
    const s = await open(LIST, { clipboard });
    const button = within(await row()).getByRole('button', { name: /^Share/ });
    await s.user.click(button);
    const field = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Share link' });
    expect(field.value).toBe(window.location.origin + PATH);
    await waitFor(() => {
      expect(document.activeElement).toBe(field);
    });
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, field.value.length]);
    expect(screen.getByRole('dialog').textContent).toContain('Could not copy the link');
    expect(screen.queryByText('Link copied')).toBeNull();
    await s.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(document.activeElement).toBe(button);
    });
  });
});

describe('Share view', () => {
  it('copies the list with its filters, and the times that are shown', async () => {
    const s = await open(`${LIST}&severity=SEV2`);
    await row();
    // The list has read on since the range was picked.
    now = T + 7 * MIN;
    fireEvent.focus(window);
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(screen.getByText(/^As of 13:10/)).toBeTruthy();
    });
    await s.user.click(screen.getByRole('button', { name: 'Share view' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const url = new URL(copied());
    expect(url.pathname).toBe('/t/demo/alerts/history');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      from: '2026-11-19T07:03:00.000Z',
      to: '2026-11-19T13:10:00.000Z',
      refresh: 'off',
      severity: 'SEV2',
    });
  });

  it('before there is an answer it ends now, not when the range was picked (code review r1 finding 5)', async () => {
    const s = await open('/t/demo/alerts/history?from=now-1h&to=now&refresh=off');
    await row();
    now = T + 20 * MIN;
    vi.spyOn(s.api, 'listAlertEvents').mockReturnValue(new Promise(() => undefined));
    await s.user.click(screen.getByRole('radio', { name: 'Firing' }));
    await waitFor(() => {
      expect(locationOf(s.router)).toContain('state=firing');
    });
    await s.user.click(screen.getByRole('button', { name: 'Share view' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const url = new URL(copied());
    expect(url.searchParams.get('from')).toBe('2026-11-19T12:23:00.000Z');
    expect(url.searchParams.get('to')).toBe('2026-11-19T13:23:00.000Z');
  });

  it('keeps fixed times, and leaves out what a message’s link said', async () => {
    const fixed = 'from=2026-11-19T12:00:00.000Z&to=2026-11-19T23:59:00.000Z&refresh=off';
    const s = await open(`/t/demo/alerts/history?${fixed}&alertLink=missing&rule=pay-1`);
    await row();
    await s.user.click(screen.getByRole('button', { name: 'Share view' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    expect(Object.fromEntries(new URL(copied()).searchParams)).toEqual({
      from: '2026-11-19T12:00:00.000Z',
      to: '2026-11-19T23:59:00.000Z',
      refresh: 'off',
      rule: 'pay-1',
    });
  });

  it('a link that is too long to open is not copied', async () => {
    const label = (n: number): string =>
      `&label=${encodeURIComponent(`l${String(n)}=${'x'.repeat(900)}`)}`;
    const s = await open(`${LIST}${[1, 2, 3, 4, 5].map(label).join('')}`);
    await s.user.click(await screen.findByRole('button', { name: 'Share view' }));
    expect(
      await screen.findByText('This link is too long to share. Remove filters or shorten values.'),
    ).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
  });
});
