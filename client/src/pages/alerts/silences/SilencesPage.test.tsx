/** `unit:silence-list` and `unit:silence-form` (ALR-077, ALR-078): the list, and the page that makes and changes one. */
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StubSilenceSeed } from '../../../api/stub/silences';
import { ApiError } from '../../../api/types';
import { say } from '../../../alerts/silences/said';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { card, HOUR, MIN, openSilences, VIEWER } from '../../../test/silenceKit';
import { locationOf, T } from '../../../test/renderApp';

beforeEach(installResizeObserver);
afterEach(() => {
  cleanup();
  act(() => {
    say(null);
  });
});

const DAY = 24 * HOUR;
const nightly = {
  repeat: {
    zone: 'Asia/Tokyo',
    unit: 'day' as const,
    every: 1,
    start: '21:00',
    end: '23:00',
    endDay: 0,
    firstDay: '2026-11-01',
    lastDay: '2026-12-31',
  },
};
const SEEDS: readonly StubSilenceSeed[] = [
  {
    uid: 'soon',
    scope: { rules: ['host-down'] },
    schedule: { from: T - 50 * MIN, until: T + 8 * MIN },
    reason: 'Moving racks',
  },
  {
    uid: 'night',
    scope: { rules: ['disk-full'] },
    schedule: nightly,
    reason: 'Backup window',
    by: 'Mina Park',
  },
  {
    uid: 'net',
    scope: { conditions: [{ label: 'region', op: 'isNot', values: ['ap-south'] }] },
    schedule: { from: T + DAY, until: T + DAY + 3 * HOUR },
    reason: 'Network work',
  },
  {
    uid: 'patch',
    scope: { boards: ['gone'] },
    schedule: {
      repeat: {
        ...nightly.repeat,
        zone: 'Europe/London',
        unit: 'week',
        weekdays: ['sat'],
        start: '02:00',
        end: '04:00',
      },
    },
    reason: 'Weekly patching',
  },
  {
    uid: 'old',
    scope: { rules: ['no-traffic'] },
    schedule: { from: T - 5 * HOUR, until: T - 2 * HOUR },
    reason: 'Known',
    endedAt: T - 3 * HOUR,
  },
  {
    uid: 'odd',
    scope: { rules: ['no-traffic'] },
    schedule: { from: T - HOUR, until: T + HOUR },
    reason: 'From the future',
    unreadable: true,
  },
];
const open = (o: Parameters<typeof openSilences>[1] = {}) =>
  openSilences('silences', { silences: SEEDS, ...o });
const reasons = (name: string): string[] =>
  card(name)
    .queryAllByRole('heading', { level: 3 })
    .map((h) => h.textContent);

describe('the list', () => {
  it('says what is muted, what comes, what repeats and what is over', async () => {
    await open();
    await screen.findByRole('region', { name: 'Muted now' });
    expect(reasons('Muted now')).toEqual(['Moving racks', 'Backup window']);
    expect(reasons('Coming up')).toEqual(['Network work']);
    expect(reasons('Repeating')).toEqual(['Weekly patching']);
    await waitFor(() => {
      expect(reasons('Ended')).toEqual(['Known']);
    });
    const now = card('Muted now');
    expect(now.getByText('8 min')).toBeInTheDocument();
    expect(now.getByText('left, still firing')).toBeInTheDocument();
    expect(now.getByText('3 alerts muted')).toBeInTheDocument();
    expect(now.getByText('by Mina Park')).toBeInTheDocument();
    // How many, beside the title.
    expect(
      screen.getByRole('region', { name: 'Muted now' }).querySelector('h2')?.nextSibling,
    ).toHaveTextContent('2');
    // Its own zone is said, as it isn't the person's.
    expect(now.getByText('Every day, 21:00 to 23:00 Tokyo time')).toBeInTheDocument();
    expect(now.getByText('until 14:00')).toBeInTheDocument();
    // The bar goes from the start to the end, and says both.
    expect(now.getByText('since 12:13')).toBeInTheDocument();
    const gone = document.querySelector<HTMLElement>('[data-gone] > span');
    expect(Number(gone?.style.getPropertyValue('--share'))).toBeCloseTo(50 / 58, 5);
    expect(card('Coming up').getByText('Tomorrow')).toBeInTheDocument();
    expect(card('Coming up').getByText('is not')).toBeInTheDocument();
    expect(card('Repeating').getByText('Every Saturday')).toBeInTheDocument();
    expect(card('Repeating').getByText('02:00 to 04:00, next Sat 21 Nov')).toBeInTheDocument();
    expect(
      card('Repeating').getByText('a board that isn’t in Shared any more'),
    ).toBeInTheDocument();
    expect(card('Ended').getByText('ended by Ada Okafor')).toBeInTheDocument();
    // One that can't be read mutes nothing, and that is said.
    expect(screen.getByText(/^1 silence can’t be read .* mutes nothing/)).toBeInTheDocument();
  });

  it('ends one, says who is told, and offers to make it again', async () => {
    const { user, stub, router } = await open();
    await user.click(await screen.findByRole('button', { name: 'End now: Moving racks' }));
    expect(
      await screen.findByText(
        /^Ended\. 3 alerts it muted are told now, if they still fire and nothing else silences them\./,
      ),
    ).toBeInTheDocument();
    expect(stub.sent).toEqual([{ what: 'end', body: { uid: 'soon', which: 'all' } }]);
    await waitFor(() => {
      expect(reasons('Muted now')).toEqual(['Backup window']);
    });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Make again' }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/\/alerts\/silences\/new\?.*copy=soon/);
    });
    // As long as before, from now.
    expect(await screen.findByRole('textbox', { name: 'Reason' })).toHaveValue('Moving racks');
    expect(screen.getByRole('button', { name: 'Now' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Silence until 14:01' })).toBeInTheDocument();
  });

  it('of a repeating one ends this time alone, or all', async () => {
    const { user, stub } = await open();
    await user.click(await screen.findByRole('button', { name: 'End now: Backup window' }));
    const menu = within(await screen.findByRole('menu', { name: 'End now: Backup window' }));
    expect(menu.getByText('It comes back 12:00 tomorrow')).toBeInTheDocument();
    await user.click(menu.getByRole('menuitem', { name: /^Only this time/ }));
    await screen.findByText(/^Ended for this time\./);
    expect(stub.sent[0]?.body).toEqual({ uid: 'night', which: 'window' });
    await waitFor(() => {
      expect(reasons('Repeating')).toContain('Backup window');
    });
  });

  it('cancels one that is to come, and extends', async () => {
    const { user, stub } = await open();
    await user.click(await screen.findByRole('button', { name: 'Cancel it: Network work' }));
    await screen.findByText('Cancelled. It will not begin.');
    await user.click(screen.getByRole('button', { name: '+30 min: Moving racks' }));
    await screen.findByText('Silenced until 13:41.');
    expect(stub.sent.at(-1)?.body).toMatchObject({ uid: 'soon', etag: '1', minutes: 30 });
    // A repeating one can't be extended.
    expect(screen.queryByRole('button', { name: '+30 min: Backup window' })).toBeNull();
  });

  it('a refusal is said, and nothing is changed', async () => {
    const { user, stub } = await open();
    stub.failure.extend = new ApiError('invalid', 'x', {
      fields: [{ pointer: '/minutes', messageKey: 'silence.too_long' }],
    });
    await user.click(await screen.findByRole('button', { name: '+1 hour: Moving racks' }));
    expect(await screen.findByText(/at most 30 days without a break/)).toBeInTheDocument();
  });

  it('who may not silence sees all of it, and why there is nothing to press', async () => {
    await open({ permissions: VIEWER });
    await screen.findByText(/^You can look, but not silence/);
    expect(reasons('Muted now')).toHaveLength(2);
    expect(screen.queryByRole('link', { name: 'New silence' })).toBeNull();
    expect(screen.queryByRole('button', { name: /End now|\+1 hour|Cancel/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Change|Copy|Make again/ })).toBeNull();
  });

  it('an empty list isn’t taken for a failed read', async () => {
    const app = await openSilences('silences');
    expect(
      await screen.findByText('Nothing is muted. Every alert reaches its people.'),
    ).toBeInTheDocument();
    // Once for the whole page, not in each of its sections.
    expect(document.querySelector('[data-silence-card]')).toBeNull();
    cleanup();
    app.stub.failure.list = new ApiError('unavailable', 'x');
    app.queryClient.clear();
    const { renderApp } = await import('../../../test/renderApp');
    renderApp('/t/demo/alerts/silences', { api: app.api, queryClient: app.queryClient });
    expect(
      await screen.findByText(
        /could not be read\. Some alerts may be silenced all the same/,
        {},
        { timeout: 4_000 },
      ),
    ).toBeInTheDocument();
  });

  it('says that the ended ones can’t be read, also when there were none before and nothing else', async () => {
    const { stub, user, queryClient } = await openSilences('silences');
    await screen.findByText('Nothing is muted. Every alert reaches its people.');
    const list = stub.list.bind(stub);
    const failing = vi
      .spyOn(stub, 'list')
      .mockImplementation((req) =>
        req.state?.includes('ended') === true
          ? Promise.reject(new ApiError('unavailable', 'x'))
          : list(req),
      );
    void queryClient.invalidateQueries({ queryKey: ['silences', 'ended'] });
    const again = await screen.findByRole('button', { name: 'Try again' }, { timeout: 8_000 });
    expect(card('Ended').getByRole('alert')).toContainElement(again);
    failing.mockRestore();
    await user.click(again);
    await waitFor(() => {
      expect(document.querySelector('[data-silence-card]')).toBeNull();
    });
  }, 15_000);

  it('what is over has no colour of its own: amber is for what ends soon', async () => {
    await open();
    await screen.findByRole('region', { name: 'Ended' });
    expect(screen.getByRole('region', { name: 'Ended' })).toHaveAttribute('data-hue', 'none');
  });
});

describe('the form', () => {
  const save = () =>
    screen.getByRole('button', { name: /^(Silence (until|from|every)|Save changes)/ });
  const ready = () =>
    waitFor(() => {
      expect(document.querySelector('[data-muted-count]')).not.toBeNull();
      expect(save()).not.toHaveAttribute('aria-disabled');
    });

  it('chooses from what is there, every Saturday night, and shows the other silences', async () => {
    const { user, stub, router } = await openSilences('silences/new', { silences: SEEDS });
    await screen.findByRole('region', { name: 'region' });
    await user.click(save());
    expect(screen.getByText('Choose what to silence')).toBeInTheDocument();
    await user.click(
      within(screen.getByRole('region', { name: 'region' })).getByRole('checkbox', {
        name: /^ap-south/,
      }),
    );
    await ready();
    expect(document.querySelector('[data-muted-count]')).toHaveTextContent('2');
    await user.click(screen.getByRole('button', { name: /region is: turn into/ }));
    await waitFor(() => {
      expect(document.querySelector('[data-muted-count]')).toHaveTextContent('2');
      expect(screen.getByText('db-04')).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /region is not: turn into/ }));
    await user.click(screen.getByRole('radio', { name: 'Weekly' }));
    // The block takes the arrows: an hour and a half later, a day on.
    const block = screen.getByRole('slider', { name: /^Silence\./ });
    act(() => {
      block.focus();
    });
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowRight}{Shift>}{ArrowDown}{/Shift}');
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Tomorrow 14:00 to 15:15');
    expect(screen.getByRole('slider')).toHaveFocus();
    expect(screen.getByTitle(/^Network work: Tomorrow 13:03 to 16:03/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Planned work' }));
    await ready();
    await user.click(screen.getByRole('button', { name: 'Silence every Friday' }));
    await waitFor(() => {
      expect(locationOf(router)).toMatch(/\/alerts\/silences\?/);
    });
    expect(stub.sent.at(-1)?.body).toMatchObject({
      scope: { conditions: [{ label: 'region', op: 'is', values: ['ap-south'] }] },
      schedule: {
        repeat: {
          unit: 'week',
          weekdays: ['fri'],
          start: '14:00',
          end: '15:15',
          zone: 'Europe/London',
        },
      },
      reason: 'Planned work',
    });
    await waitFor(() => {
      expect(reasons('Repeating')).toContain('Planned work');
    });
  });

  it('finds by a part of a name, and takes all that start with it', async () => {
    const { user, stub } = await openSilences('silences/new');
    await screen.findByRole('region', { name: 'host' });
    await user.type(screen.getByRole('searchbox', { name: /^Search rules/ }), 'web');
    await user.click(await screen.findByRole('button', { name: 'all that start with web' }));
    await ready();
    expect(document.querySelector('[data-muted-count]')).toHaveTextContent('3');
    expect(screen.queryByRole('region', { name: 'region' })).toBeNull();
    await user.type(screen.getByRole('textbox', { name: 'Reason' }), 'Web{Enter}');
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({
        scope: { conditions: [{ label: 'host', op: 'startsWith', values: ['web'] }] },
      });
    });
  });

  it('changes the reason alone, and sends the rest as it was read', async () => {
    const { user, stub } = await openSilences('silences/night', { silences: SEEDS });
    const reason = await screen.findByRole('textbox', { name: 'Reason' });
    // Its times are those of its own zone, and that is said.
    expect(screen.getByText(/^Times are in Asia\/Tokyo, because/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Start time' })).toHaveValue('21:00');
    await user.type(reason, ' at night');
    await ready();
    await user.click(save());
    await waitFor(() => {
      expect(stub.sent[0]).toMatchObject({
        what: 'update',
        body: {
          scope: { rules: ['disk-full'] },
          schedule: nightly,
          reason: 'Backup window at night',
        },
      });
    });
  });

  it('a repeating one that has run for weeks moves from the day in sight', async () => {
    const { user, stub } = await openSilences('silences/patch', { silences: SEEDS });
    const block = await screen.findByRole('slider');
    expect(block).toHaveAttribute('aria-valuetext', 'Sat 21 Nov 02:00 to 04:00');
    act(() => {
      block.focus();
    });
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Sun 22 Nov 02:00 to 04:00',
    );
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('slider')).toHaveAttribute(
      'aria-valuetext',
      'Sun 22 Nov 02:15 to 04:15',
    );
    const slider = screen.getByRole('slider');
    const n = (k: string): number => Number(slider.getAttribute(k));
    expect(slider).toHaveAttribute('aria-valuemin');
    expect(n('aria-valuenow')).toBeGreaterThanOrEqual(n('aria-valuemin'));
    expect(n('aria-valuenow')).toBeLessThanOrEqual(n('aria-valuemax'));
    await ready();
    await user.click(save());
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({
        schedule: { repeat: { weekdays: ['sun'], start: '02:15', end: '04:15' } },
      });
    });
  });

  it('a repeating one that is moved back to today shows today, and says that it begins at once', async () => {
    const { user } = await openSilences('silences/patch', { silences: SEEDS });
    const today = () => document.querySelector('[data-today]');
    const block = await screen.findByRole('slider');
    expect(today()).toBeNull();
    expect(screen.queryByText(/^It begins at once/)).toBeNull();
    act(() => {
      block.focus();
    });
    await user.keyboard('{ArrowLeft}{ArrowLeft}');
    expect(today()).not.toBeNull();
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Today 13:03 to 15:03');
    expect(screen.getByRole('slider')).toHaveFocus();
    expect(screen.getByText('It begins at once and mutes until 15:03.')).toBeInTheDocument();
    await user.keyboard('{ArrowRight}');
    expect(screen.queryByText(/^It begins at once/)).toBeNull();
  });

  it.each(['a press on a free place', 'a drag'])('%s shows what comes of it', async (how) => {
    await openSilences('silences/patch', { silences: SEEDS });
    const block = await screen.findByRole('slider');
    const week = screen.getByRole('group', { name: 'The week' });
    week.setPointerCapture = () => undefined;
    const days = block.parentElement as HTMLElement;
    // 100 px a day from Friday the 20th, 10 px an hour.
    days.getBoundingClientRect = () => new DOMRect(0, 0, 700, 240);
    const at = (x: number, y: number) => ({ clientX: x, clientY: y, pointerId: 1, button: 0 });
    if (how === 'a drag') {
      fireEvent.pointerDown(block, at(150, 25));
      fireEvent.pointerMove(week, at(-50, 25));
      fireEvent.pointerUp(week, at(-50, 25));
    } else {
      // Thursday the 26th: the nearest Saturday is the 28th, so the 21st goes to today.
      fireEvent.pointerDown(week, at(650, 130));
      fireEvent.pointerUp(week, at(650, 130));
    }
    expect(document.querySelector('[data-today]')).not.toBeNull();
    expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toMatch(/^Today 13:0[03]/);
    expect(screen.getByText(/^It begins at once and mutes until/)).toBeInTheDocument();
  });

  it('a planned one that is changed to begin now says so too', async () => {
    const { user } = await openSilences('silences/net', { silences: SEEDS });
    await user.click(await screen.findByRole('button', { name: 'Now' }));
    expect(screen.getByText('It begins at once and mutes until 16:03.')).toBeInTheDocument();
    cleanup();
    // One that holds already begins no more, and of a new one the button says it.
    await openSilences('silences/soon', { silences: SEEDS });
    await screen.findByRole('textbox', { name: 'Reason' });
    expect(screen.queryByText(/^It begins at once/)).toBeNull();
  });

  it('one that was ended for today is not said to begin at once, nor drawn before its next time', async () => {
    const noon = {
      repeat: { ...nightly.repeat, zone: 'Europe/London', start: '12:00', end: '14:30' },
    };
    const app = await openSilences('silences', {
      silences: [{ uid: 'noon', scope: { rules: ['disk-full'] }, schedule: noon, reason: 'Noon' }],
    });
    await screen.findByRole('region', { name: 'Muted now' });
    await app.stub.end('noon', 'window');
    await act(() => app.queryClient.invalidateQueries());
    await act(() => app.router.navigate('/t/demo/alerts/silences/noon'));
    const block = await screen.findByRole('slider');
    expect(block).toHaveAttribute('aria-valuetext', 'Tomorrow 12:00 to 14:30');
    expect(screen.queryByText(/^It begins at once/)).toBeNull();
    // Nor when it is changed: the server starts it no earlier than the end that it would have had.
    act(() => {
      block.focus();
    });
    await app.user.keyboard('{Shift>}{ArrowDown}{/Shift}');
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Today 14:30 to 14:45');
    expect(screen.queryByText(/^It begins at once/)).toBeNull();
  });

  it('says when the other silences aren’t known, or are old', async () => {
    const app = await openSilences('silences/new', {
      silences: SEEDS,
      unread: new ApiError('unavailable', 'x'),
    });
    const when = within(await screen.findByRole('region', { name: 'When' }));
    expect(await when.findByText(/^The silences could not be read\. Some/)).toBeInTheDocument();
    delete app.stub.failure.list;
    await act(() => app.queryClient.invalidateQueries());
    await waitFor(() => {
      expect(when.queryByText(/^The silences could not be read/)).toBeNull();
    });
    app.stub.failure.list = new ApiError('unavailable', 'x');
    await act(() => app.queryClient.invalidateQueries());
    expect(
      await when.findByText(/^The silences could not be read again\. This is as of \d\d:\d\d/),
    ).toBeInTheDocument();
  });

  it('the end time of a whole weekend keeps its day', async () => {
    const weekend = {
      repeat: {
        ...nightly.repeat,
        zone: 'Europe/London',
        unit: 'week' as const,
        weekdays: ['fri' as const],
        start: '18:00',
        end: '08:00',
        endDay: 3,
        firstDay: '2026-11-20',
      },
    };
    const { user } = await openSilences('silences/we', {
      silences: [{ uid: 'we', scope: { rules: ['disk-full'] }, schedule: weekend, reason: 'Move' }],
    });
    const end = await screen.findByRole('textbox', { name: 'End time' });
    expect(screen.getByRole('button', { name: 'End day: Mon 23 Nov' })).toBeInTheDocument();
    await user.clear(end);
    await user.type(end, '0900{Enter}');
    expect(screen.getByRole('button', { name: 'End day: Mon 23 Nov' })).toBeInTheDocument();
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('button', { name: 'End day: Mon 23 Nov' })).toBeInTheDocument();
    expect(end).toHaveValue('09:15');
  });

  it('a change whose answer was lost is not somebody else’s', async () => {
    const { user, stub } = await openSilences('silences/soon', { silences: SEEDS });
    const update = stub.update.bind(stub);
    let lost = true;
    stub.update = async (...a) => {
      const done = await update(...a);
      if (!lost) return done;
      lost = false;
      throw new ApiError('network', 'x');
    };
    await user.type(await screen.findByRole('textbox', { name: 'Reason' }), '!');
    await ready();
    await user.click(save());
    await screen.findByText(/didn’t answer/);
    // Changed further, it goes over the person's own.
    await user.type(screen.getByRole('textbox', { name: 'Reason' }), '!');
    await user.click(save());
    await waitFor(async () => {
      expect((await stub.get('soon')).reason).toBe('Moving racks!!');
    });
    expect(await screen.findByRole('region', { name: 'Muted now' })).toBeInTheDocument();
    cleanup();
    const same = await openSilences('silences/soon', { silences: SEEDS });
    const write = same.stub.update.bind(same.stub);
    same.stub.update = async (...a) => {
      await write(...a);
      throw new ApiError('network', 'x');
    };
    await same.user.type(await screen.findByRole('textbox', { name: 'Reason' }), '!');
    await ready();
    await same.user.click(save());
    await screen.findByText(/didn’t answer/);
    same.stub.update = write;
    await same.user.click(save());
    expect(await screen.findByRole('region', { name: 'Muted now' })).toBeInTheDocument();
    expect(screen.queryByText(/^Somebody else/)).toBeNull();
  });

  it('says in words that nothing is chosen yet', async () => {
    await openSilences('silences/new');
    const mutes = within(await screen.findByRole('region', { name: 'It mutes' }));
    expect(mutes.getByText(/^Nothing yet\./)).toBeInTheDocument();
  });

  it('looks for a value among all of them when only the first were read', async () => {
    const app = await openSilences('silences');
    const labels = app.stub.labels.bind(app.stub);
    const asked: (string | undefined)[] = [];
    app.stub.labels = async (name, signal, q) => {
      const all = await labels(name, signal);
      if (name !== 'host') return all;
      asked.push(q);
      return q === undefined
        ? { items: all.items.filter((v) => v.value === 'db-04'), truncated: true }
        : { items: all.items.filter((v) => v.value.includes(q)), truncated: false };
    };
    await act(() => app.router.navigate('/t/demo/alerts/silences/new'));
    await screen.findByRole('region', { name: 'host' });
    const box = screen.getByRole('searchbox', { name: /^Search rules/ });
    await app.user.type(box, 'web-31');
    expect(await screen.findByRole('checkbox', { name: /^web-31/ })).toBeInTheDocument();
    expect(asked).toContain('web-31');
    expect(screen.queryByText(/^Nothing is called/)).toBeNull();
    await app.user.clear(box);
    await app.user.type(box, 'nowhere');
    expect(await screen.findByText('Nothing is called “nowhere”.')).toBeInTheDocument();
  });

  it('one that has begun keeps its start', async () => {
    const { user, stub } = await openSilences('silences/soon', { silences: SEEDS });
    expect(await screen.findByText('Began 12:13')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Start time' })).toBeNull();
    const end = screen.getByRole('textbox', { name: 'End time' });
    await user.clear(end);
    await user.type(end, '1500{Enter}');
    await ready();
    await user.click(save());
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({
        schedule: { from: T - 50 * MIN, until: Date.UTC(2026, 10, 19, 15) },
      });
    });
  });

  it('when somebody else changed it, nothing is saved, and it is shown as it is now', async () => {
    const { user, stub } = await openSilences('silences/soon', { silences: SEEDS });
    const reason = await screen.findByRole('textbox', { name: 'Reason' });
    await user.type(reason, '!');
    await ready();
    await stub.extend('soon', '1', 60);
    await user.click(save());
    expect(await screen.findByText(/^Somebody else changed this silence/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show how it is now' }));
    expect(await screen.findByRole('textbox', { name: 'End time' })).toHaveValue('14:11');
    expect(screen.getByRole('textbox', { name: 'Reason' })).toHaveValue('Moving racks');
  });

  it('one that is over can only be made anew', async () => {
    const { stub, user } = await openSilences('silences/old', { silences: SEEDS });
    expect(
      await screen.findByText('This silence is over. Saving makes a new one.'),
    ).toBeInTheDocument();
    await ready();
    await user.click(save());
    await waitFor(() => {
      expect(stub.sent[0]).toMatchObject({ what: 'create', body: { schedule: { minutes: 180 } } });
    });
  });

  it('a label with hidden values is refused in words, beside what is chosen', async () => {
    const masked = { conditions: [{ label: 'user', op: 'is' as const, values: ['[redacted]'] }] };
    await openSilences('silences/new?copy=m', {
      silences: [{ uid: 'm', scope: masked, schedule: { minutes: 5 }, reason: 'One user' }],
    });
    const what = within(await screen.findByRole('region', { name: 'What' }));
    expect(await what.findByText(/has hidden values, so it can’t be used/)).toBeInTheDocument();
  });

  it('asks before it is left with something unsaved, and is for the Responder role', async () => {
    const { user } = await openSilences('silences/new');
    await user.type(await screen.findByRole('textbox', { name: 'Reason' }), 'x');
    await user.click(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: 'Rules' }),
    );
    expect(await screen.findByText(/^This silence isn’t saved/)).toBeInTheDocument();
    cleanup();
    await openSilences('silences/new', { permissions: VIEWER });
    expect(await screen.findByText('This page needs the role Responder')).toBeInTheDocument();
  });
});
