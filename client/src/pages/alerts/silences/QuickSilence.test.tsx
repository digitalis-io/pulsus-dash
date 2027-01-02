/** `unit:silence-quick` (ALR-077): silencing an alert where it is seen. It never covers more than the person saw. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiError } from '../../../api/types';
import { zoneText } from '../../../alerts/silences/words';
import { say } from '../../../alerts/silences/said';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { silenceMarkLoader } from '../../../shell/silenceMark';
import { MIN, openSilences, VIEWER } from '../../../test/silenceKit';
import { T } from '../../../test/renderApp';

beforeEach(installResizeObserver);
afterEach(() => {
  cleanup();
  act(() => {
    say(null);
  });
});

/** The form over the first row, which is web-21. */
async function open(o: Parameters<typeof openSilences>[1] = {}) {
  const app = await openSilences('history?from=now-1h&to=now', o);
  const grid = await screen.findByRole('grid', { name: 'Alert history' });
  await app.user.click(
    within(grid).getAllByRole('button', { name: /^Silence / })[0] as HTMLElement,
  );
  const form = within(await screen.findByRole('dialog', { name: /^Silence: Host is down/ }));
  await form.findByText('alert muted right now');
  return { ...app, form };
}
type Form = Awaited<ReturnType<typeof open>>['form'];
const save = (form: Form) => form.getByRole('button', { name: /^Silence until/ });
const count = (): string => document.querySelector('[data-muted-count]')?.textContent ?? '';

describe('from an alert', () => {
  it('silences this very alert for an hour, with a reason, and says so', async () => {
    const { form, user, stub } = await open();
    expect(form.getAllByRole('checkbox').every((c) => (c as HTMLInputElement).checked)).toBe(true);
    expect(count()).toBe('1');
    // Without a reason nothing is sent; the field has the focus and says why.
    await user.click(save(form));
    expect(form.getByRole('alert')).toHaveTextContent('Say why, then it is done.');
    expect(form.getByRole('textbox', { name: 'Reason' })).toHaveFocus();
    expect(stub.sent).toEqual([]);
    await user.keyboard('Disk is being swapped{Enter}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(stub.sent).toHaveLength(1);
    expect(stub.sent[0]?.body).toMatchObject({
      scope: { alerts: [{ rule: 'host-down', instance: '4'.padStart(32, '0') }] },
      schedule: { minutes: 60 },
      reason: 'Disk is being swapped',
      confirmRules: 1,
    });
    expect(await screen.findByText('1 alert silenced until 14:03.')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: '1 silence now' })).toBeInTheDocument();
    // Undo ends it.
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(stub.sent.at(-1)).toMatchObject({ what: 'end', body: { which: 'all' } });
    });
    await waitFor(() => {
      expect(screen.queryByRole('link', { name: /silence now/ })).toBeNull();
    });
  });

  it('a line less mutes all that are like it, and shows them before it is saved', async () => {
    const { form, user, stub } = await open();
    await user.click(form.getByRole('checkbox', { name: /^host/ }));
    // The number of the question before is no answer to this one: Save waits.
    expect(save(form)).toHaveAttribute('aria-disabled', 'true');
    await waitFor(() => {
      expect(count()).toBe('2');
    });
    expect(form.getByText('web-22')).toBeInTheDocument();
    await user.click(form.getByRole('button', { name: 'Restart' }));
    await waitFor(() => {
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
    await user.click(save(form));
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({
        scope: {
          rules: ['host-down'],
          conditions: [{ label: 'region', op: 'is', values: ['ap-south'] }],
        },
        confirmRules: 1,
      });
    });
  });

  it('a press before the count is there waits for it, and holds only for the same number', async () => {
    const { form, user, stub } = await open();
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    await user.click(form.getByRole('button', { name: /^30 min/ }));
    await user.click(form.getByRole('button', { name: /^Silence until 13:33/ }));
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({ schedule: { minutes: 30 } });
    });
    cleanup();
    const wide = await open();
    await wide.user.type(wide.form.getByRole('textbox', { name: 'Reason' }), 'Known');
    await wide.user.click(wide.form.getByRole('checkbox', { name: /^host/ }));
    await wide.user.keyboard('{Tab}');
    await wide.user.click(save(wide.form));
    await waitFor(() => {
      expect(count()).toBe('2');
    });
    await waitFor(() => {
      expect(save(wide.form)).not.toHaveAttribute('aria-disabled');
    });
    expect(wide.stub.sent).toEqual([]);
  });

  it('every alert is asked about once more, and a second Enter doesn’t agree to it', async () => {
    const { form, user, stub } = await open();
    for (const c of form.getAllByRole('checkbox')) await user.click(c);
    expect(form.getByText('Nothing ticked: this is every alert')).toBeInTheDocument();
    await waitFor(() => {
      expect(count()).toBe('5');
    });
    await waitFor(() => {
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Move{Enter}');
    const ask = within(await form.findByRole('alertdialog'));
    expect(ask.getByText('5 alerts from 7 rules go quiet.')).toBeInTheDocument();
    expect(ask.getByText(/This is everything\. Sure\?/)).toBeInTheDocument();
    expect(ask.getByRole('button', { name: 'Back' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(form.queryByRole('alertdialog')).toBeNull();
    expect(stub.sent).toEqual([]);
    await user.click(save(form));
    await user.click(form.getByRole('button', { name: 'Silence all 5' }));
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({ scope: { everything: true }, confirmRules: 7 });
    });
  });

  it('is asked again when it covers more by the time it is saved', async () => {
    const { form, user, stub } = await open();
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    stub.failure.create = new ApiError('conflict', 'x', {
      detail: { hint: { reason: 'silence.confirm', confirmRules: 3, unsure: 2, alerts: 4 } },
    });
    await user.click(save(form));
    const ask = within(await form.findByRole('alertdialog'));
    expect(ask.getByText(/^It is more by now\./)).toBeInTheDocument();
    expect(ask.getByText('4 alerts from 3 rules go quiet.')).toBeInTheDocument();
    expect(ask.getByText(/2 of these rules can’t be judged now\./)).toBeInTheDocument();
    delete stub.failure.create;
    await user.click(ask.getByRole('button', { name: 'Silence all 4' }));
    await waitFor(() => {
      expect(stub.sent.at(-1)?.body).toMatchObject({ confirmRules: 3 });
    });
  });

  it('names the rules that can’t be judged, and says nothing of messages that couldn’t be counted', async () => {
    const app = await openSilences('history?from=now-1h&to=now');
    app.stub.extra = {
      unsure: { count: 2, rules: [{ kind: 'rule', uid: 'q', title: 'Queue is long' }] },
      onTheirWay: null,
      heldBack: 3,
      warnings: ['unsureRules', 'otherRules', 'ruleLevelNotCovered', 'overlaps'],
    };
    const grid = await screen.findByRole('grid', { name: 'Alert history' });
    await app.user.click(
      within(grid).getAllByRole('button', { name: /^Silence / })[0] as HTMLElement,
    );
    const form = within(await screen.findByRole('dialog'));
    expect(await form.findByText('2 rules can’t be judged now.')).toBeInTheDocument();
    expect(form.getByText('Queue is long')).toBeInTheDocument();
    expect(form.getByText('and 1 more')).toBeInTheDocument();
    expect(form.getByText(/3 other alerts are held back/)).toBeInTheDocument();
    expect(form.getByText(/rules that you can’t see/)).toBeInTheDocument();
    expect(form.getByText(/no data at all, people are still told/)).toBeInTheDocument();
    expect(form.getByText(/Another silence mutes it already/)).toBeInTheDocument();
    expect(form.queryByText(/on (their|its) way/)).toBeNull();
  });

  it('stays open when the alert ends meanwhile', async () => {
    const app = await openSilences('history?from=now-1h&to=now');
    const grid = await screen.findByRole('grid', { name: 'Alert history' });
    await app.user.click(within(grid).getAllByRole('link')[0] as HTMLElement);
    await app.user.click(await screen.findByRole('button', { name: 'Silence' }));
    const form = within(await screen.findByRole('dialog', { name: /^Silence: / }));
    await app.user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    const events = await app.api.events();
    events.reset(
      events.events.map((e, i) => (i === 0 ? { ...e, end: T, endedBy: 'resolved' } : e)),
    );
    await act(() => app.queryClient.invalidateQueries());
    expect(await screen.findAllByText(/Resolved/)).not.toHaveLength(0);
    expect(form.getByRole('textbox', { name: 'Reason' })).toHaveValue('Known');
  });

  it('can’t be saved while nobody knows what it covers', async () => {
    const app = await openSilences('history?from=now-1h&to=now');
    app.stub.failure.preview = new ApiError('unavailable', 'x');
    const grid = await screen.findByRole('grid', { name: 'Alert history' });
    await app.user.click(
      within(grid).getAllByRole('button', { name: /^Silence / })[0] as HTMLElement,
    );
    const form = within(await screen.findByRole('dialog'));
    await form.findByText(/could not be counted/, {}, { timeout: 4_000 });
    await app.user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known{Enter}');
    expect(app.stub.sent).toEqual([]);
    delete app.stub.failure.preview;
    await app.user.click(form.getByRole('button', { name: 'Try again' }));
    await form.findByText('alert muted right now');
  });

  it('sent twice after a lost answer, it is made once', async () => {
    const { form, user, stub } = await open();
    const create = stub.create.bind(stub);
    let lost = true;
    stub.create = async (b) => {
      const made = await create(b);
      if (!lost) return made;
      lost = false;
      throw new ApiError('network', 'x');
    };
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    await user.click(save(form));
    expect(await form.findByText(/didn’t answer/)).toBeInTheDocument();
    await user.click(save(form));
    await screen.findByText(/^1 alert silenced until/);
    expect((await stub.list({})).items).toHaveLength(1);
  });

  it('after a lost answer a narrower and shorter one takes the place of the first', async () => {
    const { form, user, stub } = await open();
    const create = stub.create.bind(stub);
    let lost = true;
    stub.create = async (b) => {
      const made = await create(b);
      if (!lost) return made;
      lost = false;
      throw new ApiError('network', 'x');
    };
    await user.click(form.getByRole('checkbox', { name: /^host/ }));
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    await waitFor(() => {
      expect(count()).toBe('2');
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
    await user.click(save(form));
    await form.findByText(/didn’t answer/);
    await user.click(form.getByRole('checkbox', { name: /^host/ }));
    await user.click(form.getByRole('button', { name: /^30 min/ }));
    await waitFor(() => {
      expect(count()).toBe('1');
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
    await user.click(form.getByRole('button', { name: 'Silence until 13:33' }));
    expect(await screen.findByText('1 alert silenced until 13:33.')).toBeInTheDocument();
    const { items } = await stub.list({});
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      scope: { alerts: [{ rule: 'host-down', instance: '4'.padStart(32, '0') }] },
      window: { start: T, end: T + 30 * MIN },
      muting: 1,
    });
  });

  it('after a lost answer one that is over by then is made anew', async () => {
    const { form, user, stub } = await open();
    const create = stub.create.bind(stub);
    let lost = true;
    stub.create = async (b) => {
      const made = await create(b);
      if (!lost) return made;
      lost = false;
      await stub.end(made.silence.uid, 'all');
      throw new ApiError('network', 'x');
    };
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    await user.click(save(form));
    await form.findByText(/didn’t answer/);
    await user.click(save(form));
    await screen.findByText(/^1 alert silenced until/);
    expect((await stub.list({ state: ['active'] })).items).toHaveLength(1);
  });

  it('Enter in the reason doesn’t agree to a wide one', async () => {
    const { form, user, stub } = await open();
    for (const c of form.getAllByRole('checkbox')) await user.click(c);
    await waitFor(() => {
      expect(count()).toBe('5');
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
    const reason = form.getByRole('textbox', { name: 'Reason' });
    await user.type(reason, 'Move{Enter}');
    await form.findByRole('alertdialog');
    await user.click(reason);
    await user.keyboard('d{Enter}');
    expect(form.getByRole('alertdialog')).toBeInTheDocument();
    expect(stub.sent).toEqual([]);
    await user.click(form.getByRole('button', { name: 'Silence all 5' }));
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({ reason: 'Moved' });
    });
  });

  it('a press is forgotten when what it mutes can’t be counted', async () => {
    const { form, user, stub } = await open();
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    stub.failure.preview = new ApiError('unavailable', 'x');
    await user.click(form.getByRole('button', { name: /^30 min/ }));
    await user.click(form.getByRole('button', { name: 'Silence until 13:33' }));
    await form.findByText(/could not be counted/, {}, { timeout: 4_000 });
    delete stub.failure.preview;
    await user.click(form.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
    // A press that was still remembered would be sent now.
    await act(() => new Promise((r) => setTimeout(r, 50)));
    expect(stub.sent).toEqual([]);
    expect(form.getByRole('textbox', { name: 'Reason' })).toBeInTheDocument();
  });

  it('a question asked again is counted again before it can be saved', async () => {
    const { form, user, stub } = await open();
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    await user.click(form.getByRole('button', { name: /^30 min/ }));
    await waitFor(() => {
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
    let answer = (): void => undefined;
    const preview = stub.preview.bind(stub);
    stub.preview = async (b) => {
      await new Promise<void>((r) => {
        answer = r;
      });
      return preview(b);
    };
    // The hour was counted when the form opened.
    await user.click(form.getByRole('button', { name: /^1 hour/ }));
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(save(form)).toHaveAttribute('aria-disabled', 'true');
    act(() => {
      answer();
    });
    await waitFor(() => {
      expect(save(form)).not.toHaveAttribute('aria-disabled');
    });
  });

  it('says when the present silences aren’t known, or are old', async () => {
    const { form, queryClient, stub } = await open({ unread: new ApiError('unavailable', 'x') });
    expect(await form.findByText(/^The silences could not be read\. Some/)).toBeInTheDocument();
    delete stub.failure.list;
    await act(() => queryClient.invalidateQueries());
    await waitFor(() => {
      expect(form.queryByText(/^The silences could not be read/)).toBeNull();
    });
    stub.failure.list = new ApiError('unavailable', 'x');
    await act(() => queryClient.invalidateQueries());
    expect(await form.findByText(/^The silences could not be read again/)).toBeInTheDocument();
  });

  it('a daily one that holds from now on says so', async () => {
    const { form, user } = await open();
    await user.click(form.getByRole('button', { name: /^Another time/ }));
    await user.click(form.getByRole('radio', { name: 'Daily' }));
    expect(form.queryByText(/^It begins at once/)).toBeNull();
    const time = form.getByRole('textbox', { name: 'Start time' });
    await user.clear(time);
    await user.type(time, '12:45{Enter}');
    expect(form.getByText('It begins at once and mutes until 13:45.')).toBeInTheDocument();
  });

  it('an Undo that fails can be pressed again', async () => {
    const { form, user, stub } = await open();
    await user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known');
    await user.click(save(form));
    stub.failure.end = new ApiError('network', 'x');
    await user.click(await screen.findByRole('button', { name: 'Undo' }));
    expect(await screen.findByText(/didn’t answer/)).toBeInTheDocument();
    delete stub.failure.end;
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText(/^Ended\./)).toBeInTheDocument();
    expect((await stub.list({ state: ['active'] })).items).toHaveLength(0);
  });

  it('names the time zone when it isn’t the browser’s', async () => {
    const browser = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const here = await open({ timeZone: browser });
    expect(here.form.queryByText(zoneText(browser))).toBeNull();
    cleanup();
    const [other, name] =
      browser === 'Asia/Tokyo' ? ['Europe/London', 'London time'] : ['Asia/Tokyo', 'Tokyo time'];
    const there = await open({ timeZone: other });
    expect(there.form.getByText(name)).toBeInTheDocument();
  });

  it('another time: from tomorrow, or every week', async () => {
    const { form, user, stub } = await open();
    await user.click(form.getByRole('button', { name: /^Another time/ }));
    const time = form.getByRole('textbox', { name: 'End time' });
    await user.clear(time);
    await user.type(time, '9{Enter}');
    // Nine has been today: it is tomorrow's.
    expect(form.getByRole('button', { name: 'Silence until 09:00 tomorrow' })).toBeInTheDocument();
    await user.click(form.getByRole('radio', { name: 'Weekly' }));
    await user.click(form.getByRole('button', { name: 'Saturday' }));
    await user.click(form.getByRole('button', { name: 'Thursday' }));
    expect(await form.findByRole('button', { name: 'Silence every Saturday' })).toBeInTheDocument();
    await user.click(form.getByRole('button', { name: 'Planned work' }));
    await waitFor(() => {
      expect(form.getByRole('button', { name: 'Silence every Saturday' })).not.toHaveAttribute(
        'aria-disabled',
      );
    });
    await user.click(form.getByRole('button', { name: 'Silence every Saturday' }));
    await waitFor(() => {
      expect(stub.sent[0]?.body).toMatchObject({
        schedule: {
          repeat: { zone: 'Europe/London', unit: 'week', weekdays: ['sat'], start: '13:30' },
        },
      });
    });
    expect(await screen.findByText(/^Saved\. It begins 13:30 Sat 21 Nov\.$/)).toBeInTheDocument();
  });

  it('says what is wrong with the time beside the time', async () => {
    const { form, user } = await open();
    await user.click(form.getByRole('button', { name: /^Another time/ }));
    const time = form.getByRole('textbox', { name: 'Start time' });
    await user.click(time);
    await user.keyboard('{Escape}');
    // The dialog stays: Escape closed the list of times.
    expect(screen.getByRole('dialog', { name: /^Silence: / })).toBeInTheDocument();
    await user.clear(time);
    await user.type(time, '10:00{Enter}');
    expect(await form.findByText('No time is left in which it would hold.')).toBeInTheDocument();
  });
});

describe('who and where', () => {
  it('a rule is silenced from the list of rules', async () => {
    const app = await openSilences('rules');
    await app.api.createAlertRule({
      title: 'Host is down',
      ownerTeam: 't',
      kind: 'threshold',
      queries: [{ ref: 'A', lang: 'promql', text: 'up' }],
      condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
      interval: '1m',
      for: '0',
      severity: 'SEV1',
    });
    await app.queryClient.invalidateQueries();
    await app.user.click(await screen.findByRole('button', { name: 'Silence Host is down' }));
    const form = within(await screen.findByRole('dialog', { name: /^Silence: Host is down/ }));
    expect(form.queryByRole('checkbox')).toBeNull();
    await form.findByText(/muted right now/);
    await app.user.type(form.getByRole('textbox', { name: 'Reason' }), 'Known{Enter}');
    await waitFor(() => {
      expect(app.stub.sent[0]?.body).toMatchObject({ scope: { rules: ['r-1'] } });
    });
  });

  it('who may not silence is offered it nowhere, and the alert’s page says why', async () => {
    const app = await openSilences('history?from=now-1h&to=now', { permissions: VIEWER });
    const grid = await screen.findByRole('grid', { name: 'Alert history' });
    expect(within(grid).queryByRole('button', { name: /^Silence / })).toBeNull();
    await app.user.click(within(grid).getAllByRole('link')[0] as HTMLElement);
    const button = await screen.findByRole('button', { name: 'Silence' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/you need the Responder role/);
  });

  it('is ended an hour later by the clock of now', async () => {
    let now = T;
    const app = await openSilences('history?from=now-1h&to=now', {
      now: () => now,
      silences: [
        {
          uid: 's1',
          scope: { rules: ['host-down'] },
          schedule: { from: T, until: T + 10 * MIN },
          reason: 'Moving racks',
        },
      ],
    });
    const mark = within(
      await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-silence-mark]');
        if (el === null) throw new Error('no mark');
        return el;
      }),
    );
    expect(mark.getByText('10 min')).toBeInTheDocument();
    now = T + MIN;
    await app.user.click(mark.getByRole('button', { name: '+1 hour: Moving racks' }));
    expect(await screen.findByText('Silenced until 14:13.')).toBeInTheDocument();
    expect(app.stub.sent[0]?.body).toEqual({ uid: 's1', etag: '1', minutes: 60 });
    await waitFor(() => {
      expect(mark.queryByText(/min$/)).toBeNull();
    });
  });
});

describe('the mark in the header', () => {
  const HOUR = 60 * MIN;
  const all = {
    uid: 'all',
    scope: { everything: true as const },
    schedule: { from: T - HOUR, until: T + HOUR },
    reason: 'Moving house',
  };
  const mark = () => document.querySelector<HTMLElement>('[data-silence-mark]');

  it('says that it isn’t known, while the silences can’t be read', async () => {
    const app = await openSilences('rules', {
      silences: [all],
      unread: new ApiError('unavailable', 'x'),
    });
    const link = await screen.findByRole('link', { name: 'Silences unknown' });
    expect(link).toHaveAttribute('href', expect.stringContaining('/alerts/silences'));
    delete app.stub.failure.list;
    await act(() => app.queryClient.invalidateQueries());
    expect(await screen.findByRole('link', { name: '1 silence now' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Silences unknown' })).toBeNull();
  });

  it('says since when what it shows is old, also when nothing was silenced', async () => {
    const app = await openSilences('rules');
    await waitFor(() => {
      expect(app.queryClient.getQueryData(['silences', 'now'])).toEqual([]);
    });
    expect(mark()).toBeNull();
    app.stub.failure.list = new ApiError('unavailable', 'x');
    await act(() => app.queryClient.invalidateQueries());
    await waitFor(() => {
      expect(mark()).toHaveTextContent(/No silence\s*as of \d\d:\d\d/);
    });
    cleanup();
    const on = await openSilences('rules', { silences: [all] });
    await screen.findByRole('link', { name: '1 silence now' });
    on.stub.failure.list = new ApiError('unavailable', 'x');
    await act(() => on.queryClient.invalidateQueries());
    await waitFor(() => {
      expect(mark()).toHaveTextContent(/1 silence.*as of \d\d:\d\d/);
    });
  });

  it('with room for the bell only, still shows what isn’t known and what is about to end', async () => {
    const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
    onTestFinished(() => {
      width.mockRestore();
    });
    // In sight: it stands in the link, which is never clipped.
    const brief = () => mark()?.querySelector('a [data-brief]')?.textContent;
    await openSilences('rules', { silences: [{ ...all, unreadable: true }] });
    await waitFor(() => {
      expect(brief()).toBe('?');
    });
    cleanup();
    await openSilences('rules', { silences: [all, { ...all, uid: 'b', unreadable: true }] });
    await waitFor(() => {
      expect(brief()).toBe('1?');
    });
    cleanup();
    const old = await openSilences('rules', { silences: [all] });
    await waitFor(() => {
      expect(brief()).toBe('1');
    });
    old.stub.failure.list = new ApiError('unavailable', 'x');
    await act(() => old.queryClient.invalidateQueries());
    await waitFor(() => {
      expect(brief()).toBe('1?');
    });
    cleanup();
    await openSilences('rules', {
      silences: [{ ...all, schedule: { from: T - 50 * MIN, until: T + 8 * MIN } }],
    });
    // What is seen of it is in its name too.
    await waitFor(() => {
      expect(brief()).toBe('8 min');
    });
    expect(screen.getByRole('link', { name: '1 silence now, 1 ends in 8 min' })).toBeTruthy();
  });

  it('shows itself when its own part of the app doesn’t load, and loads it again', async () => {
    silenceMarkLoader.reset(() => Promise.reject(new Error('gone')));
    try {
      const { user } = await openSilences('rules', { silences: [all] });
      const again = await screen.findByRole('button', { name: /^Silences unknown/ });
      silenceMarkLoader.reset();
      await user.click(again);
      expect(await screen.findByRole('link', { name: '1 silence now' })).toBeInTheDocument();
    } finally {
      silenceMarkLoader.reset();
    }
  });

  it('goes by the server, whatever the browser’s clock says', async () => {
    const seed = { ...all, schedule: { from: T - 50 * MIN, until: T + 10 * MIN } };
    await openSilences('rules', {
      silences: [seed],
      now: () => T + 90 * MIN,
      serverNow: () => T,
    });
    expect(await screen.findByRole('link', { name: '1 silence now' })).toBeInTheDocument();
    expect(within(mark() as HTMLElement).getByText('10 min')).toBeInTheDocument();
    cleanup();
    await openSilences('silences', {
      silences: [{ ...seed, schedule: { from: T, until: T + 83 * MIN } }],
      now: () => T + 90 * MIN,
      serverNow: () => T,
    });
    expect(await screen.findByText('1 h 23 min')).toBeInTheDocument();
  });
});
