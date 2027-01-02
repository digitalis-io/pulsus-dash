/** `unit:audit-keep` (#992, ENT-017): how long the audit log is kept: what is said before anything goes, what becomes of lost and late answers, and the way back. */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { AuditKept } from '../../../api/audit';
import { StubApi } from '../../../api/StubApi';
import { ApiError } from '../../../api/types';
import { ANSWER_MS } from '../../../shell/tree/ChangeDialog';
import { NO_AUDIT_FILTER } from '../../../state/useAuditParams';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { renderApp, T } from '../../../test/renderApp';
import { seedWith } from '../../../test/seeds';

const OLD = '?from=2024-09-01T00:00:00Z&to=2024-10-01T00:00:00Z&refresh=off';
const KEEP = /^Keep for \d+ months…$/;
const HIDDEN = /^Entries from before 19 Oct 2025, 1[34]:0\d are hidden/;
const ASKS = /^All entries from before 19 Oct 2025, 1[34]:0\d are hidden at once \(3 now\)\. /;
let close = (): void => undefined;
beforeEach(installResizeObserver);
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

async function open(
  o: { permissions?: string[]; query?: string; before?: (s: Store, kept: Spy) => unknown } = {},
) {
  const seed = seedWith();
  if (o.permissions !== undefined) seed.session.permissions = o.permissions;
  const api = new StubApi(seed, () => T);
  const store = await api.audit();
  const spies = {
    keep: vi.spyOn(store, 'keep'),
    kept: vi.spyOn(store, 'kept'),
    list: vi.spyOn(store, 'list'),
  };
  await o.before?.(store, spies.kept);
  const query = o.query ?? '?from=now-30d&to=now&refresh=off';
  const app = renderApp(`/t/demo/admin/audit${query}`, { api, now: () => T });
  close = app.view.unmount;
  await screen.findByRole('group', { name: 'What was found' });
  return { store, ...spies, ...app };
}
type Spy = MockInstance<Store['kept']>;
type Store = Awaited<ReturnType<StubApi['audit']>>;
type Hand = ReturnType<typeof renderApp>['user'];
const dialog = () => screen.getByRole('dialog', { name: 'How long the audit log is kept' });
const press = async (user: Hand, name: string) => {
  const b = await within(dialog()).findByRole('button', { name });
  await waitFor(
    () => {
      expect(within(dialog()).getByRole('button', { name })).toBeEnabled();
    },
    { timeout: ANSWER_MS * 4 },
  );
  await user.click(b.isConnected ? b : within(dialog()).getByRole('button', { name }));
};
const choose = async (user: Hand, months: number) => {
  // The dialog takes the place of its shell when it is loaded.
  await user.click(await screen.findByRole('button', { name: /Keep entries for/ }));
  await user.click(await screen.findByRole('option', { name: `${String(months)} months` }));
};
const begin = async (user: Hand, months: number) => {
  await user.click(await screen.findByRole('button', { name: KEEP }));
  await choose(user, months);
};
/** Chosen, sent and asked; not answered yet. */
const askFor = async (user: Hand, months: number) => {
  await begin(user, months);
  await press(user, `Keep for ${String(months)} months`);
  await within(dialog()).findByText(ASKS);
};
const gone = () =>
  waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });
/** As if another administrator had done it, in another window. */
const elsewhere = async (store: Store, months: number) => {
  const e: unknown = await store.keep(months).catch((x: unknown) => x);
  if (e instanceof ApiError) await store.keep(months, String(e.detail.hint?.['confirm']));
};
const lost = () => new ApiError('network', 'x');

describe('unit:audit-keep: a shorter time', () => {
  it('is sent as sure only after it was said what goes, from when, and until when it comes back', async () => {
    const { user, keep, list } = await open();
    await begin(user, 13);
    expect(keep).not.toHaveBeenCalled();
    expect(dialog()).toHaveTextContent('Before anything changes you are told how many entries go.');
    await press(user, 'Keep for 13 months');
    const question = await within(dialog()).findByText(ASKS);
    // The server's days: its clock isn't the browser's.
    expect(question).toHaveTextContent(/For 7 days they can be brought back/);
    expect(question.parentElement).toHaveFocus();
    expect(keep.mock.calls).toEqual([[13, undefined]]);
    const before = list.mock.calls.length;
    await press(user, 'Hide these entries');
    await gone();
    // The text as it came, and nothing else.
    const refused: unknown = await (keep.mock.results[0]?.value as Promise<unknown>).catch(
      (e: unknown) => e,
    );
    const { confirm } = (refused as ApiError).detail.hint as { confirm: string };
    expect(keep.mock.calls[1]).toEqual([13, confirm]);
    expect(screen.getAllByText('The audit log is kept for 13 months now.')).toHaveLength(1);
    expect(screen.getByText(HIDDEN)).toHaveTextContent(/until 26 Nov 2026, 1[34]:0\d/i);
    await waitFor(() => {
      expect(list.mock.calls.length).toBeGreaterThan(before);
    });
    expect(screen.getByRole('button', { name: 'Keep for 13 months…' })).toHaveFocus();
  });

  it('says so when nothing is that old yet', async () => {
    const { user } = await open({
      before: (s) => {
        (s as unknown as { reset: (e: never[]) => void }).reset([]);
      },
    });
    await begin(user, 13);
    await press(user, 'Keep for 13 months');
    await within(dialog()).findByText(/are hidden at once \(none now\)/);
  });

  it('asks anew when another time is chosen, and sends nothing on Cancel', async () => {
    const { user, keep } = await open();
    await askFor(user, 13);
    await choose(user, 25);
    expect(within(dialog()).queryByText(ASKS)).toBeNull();
    await press(user, 'Keep for 25 months');
    await within(dialog()).findByText(/^All entries from before 19 Oct 2024/);
    expect(keep.mock.calls).toEqual([
      [13, undefined],
      [25, undefined],
    ]);
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await gone();
    expect(keep).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Keep for 37 months…' })).toHaveFocus();
  });

  it('is asked about once more when somebody has changed it since', async () => {
    const { user, keep, store } = await open();
    await askFor(user, 13);
    await elsewhere(store, 25);
    const n = keep.mock.calls.length;
    await press(user, 'Hide these entries');
    await within(dialog()).findByText(/^It has changed meanwhile\. This is how it is now: All/);
    expect(screen.getByRole('button', { name: KEEP, hidden: true })).toHaveTextContent('25');
    await press(user, 'Hide these entries');
    await gone();
    const sent = keep.mock.calls.slice(n).map(([, c]) => c);
    expect(sent[0]).toMatch(/^37@/);
    expect(sent[1]).toMatch(/^25@/);
  });

  it.each([
    ['and the page knows', true],
    ['and only the server knows', false],
  ])('hides and brings back nothing when somebody made it shorter still, %s', async (_, isRead) => {
    const { user, keep, kept, store } = await open();
    await begin(user, 25);
    await press(user, 'Keep for 25 months');
    await within(dialog()).findByText(/^All entries from before 19 Oct 2024/);
    await elsewhere(store, 13);
    const n = keep.mock.calls.length;
    if (isRead)
      act(() => {
        window.dispatchEvent(new Event('visibilitychange'));
      });
    else {
      // Nor can it be read: the refusal names the class.
      kept.mockRejectedValueOnce(lost());
      await press(user, 'Hide these entries');
    }
    expect(
      await within(dialog()).findByText('It has changed meanwhile: it is kept for 13 months now.'),
    ).toBeInTheDocument();
    expect(within(dialog()).queryByRole('button', { name: 'Hide these entries' })).toBeNull();
    expect(screen.queryByText(/^All entries/)).toBeNull();
    await waitFor(() => {
      expect(dialog()).toContainElement(document.activeElement as HTMLElement);
    });
    expect((await store.kept()).class).toBe(13);
    await press(user, 'Keep for 25 months');
    await gone();
    expect(keep.mock.calls.at(-1)).toEqual([25, undefined]);
    expect(keep.mock.calls.length - n).toBe(isRead ? 1 : 2);
  });

  // The pressed button is taken away while it is sent. Who had the focus then, and whether anybody, went by which came first: the next render or the browser's word that the button is disabled.
  it.each([
    [
      'refused',
      new ApiError('conflict', 'x', {
        detail: { hint: { reason: 'retention.audit.changed', class: 13 } },
      }),
    ],
    ['failed', new ApiError('unavailable', 'x')],
  ])('keeps the focus while it is sent and when it is %s, and never on a button', async (_, e) => {
    const { user, keep } = await open();
    await begin(user, 25);
    await press(user, 'Keep for 25 months');
    const question = await within(dialog()).findByText(/^All entries from before 19 Oct 2024/);
    const line = question.parentElement;
    let answer = (): void => undefined;
    keep.mockImplementationOnce(
      () =>
        new Promise((_done, fail) => {
          answer = () => {
            fail(e);
          };
        }),
    );
    await press(user, 'Hide these entries');
    expect(line).toHaveFocus();
    // The dialog looks for a lost focus in a frame.
    await act(async () => {
      for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
    });
    expect(line).toHaveFocus();
    act(answer);
    await waitFor(() => {
      expect(within(dialog()).getByRole('alert')).not.toBeEmptyDOMElement();
    });
    expect(line).toHaveFocus();
  });

  it('says that it has changed when that happens between the question and the reading after it', async () => {
    const { user, kept, store } = await open();
    await begin(user, 25);
    kept.mockImplementationOnce(async () => {
      await elsewhere(store, 13);
      return store.kept();
    });
    await press(user, 'Keep for 25 months');
    await within(dialog()).findByText('It has changed meanwhile: it is kept for 13 months now.');
  });

  it('says that it has changed when a longer time has become a shorter one', async () => {
    const { user, store } = await open();
    await begin(user, 61);
    expect(dialog()).toHaveTextContent('Holds from now on.');
    await elsewhere(store, 84);
    await press(user, 'Keep for 61 months');
    await within(dialog()).findByText(/^It has changed meanwhile\. This is how it is now: All/);
  });

  it('isn’t confirmed by an answer that it can’t read', async () => {
    const { user, keep } = await open();
    const hint = { reason: 'retention.audit.confirm' };
    keep.mockRejectedValueOnce(new ApiError('conflict', 'x', { detail: { hint } }));
    await begin(user, 13);
    await press(user, 'Keep for 13 months');
    await within(dialog()).findByText('It can’t be changed now.');
    expect(within(dialog()).queryByRole('button', { name: 'Hide these entries' })).toBeNull();
  });
});

describe('unit:audit-keep: answers', () => {
  it('a lost one: reads how it is, and is done if it was changed', async () => {
    const { user, keep, store } = await open();
    await askFor(user, 13);
    keep.mockImplementationOnce(async (months, confirm) => {
      await store.keep(months, confirm);
      throw lost();
    });
    await press(user, 'Hide these entries');
    await gone();
    expect(screen.getByText('The audit log is kept for 13 months now.')).toBeInTheDocument();
  });

  it('a lost one that changed nothing: says so, and the same press sends it again as it was', async () => {
    const { user, keep } = await open();
    await askFor(user, 13);
    keep.mockRejectedValueOnce(lost());
    await press(user, 'Hide these entries');
    await within(dialog()).findByText(/^No answer came/);
    expect(within(dialog()).getByText(ASKS)).toBeInTheDocument();
    await press(user, 'Hide these entries');
    await gone();
    expect(keep.mock.calls[2]).toEqual(keep.mock.calls[1]);
  });

  it('a lost one whose change comes only after Cancel: the page has it a few seconds later', async () => {
    const { user, keep, store } = await open();
    await begin(user, 61);
    keep.mockRejectedValueOnce(lost());
    await press(user, 'Keep for 61 months');
    await within(dialog()).findByText(/^No answer came/);
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await gone();
    await store.keep(61);
    expect(
      await screen.findByRole('button', { name: 'Keep for 61 months…' }, { timeout: 8000 }),
    ).toBeInTheDocument();
  });

  it('a lost one isn’t forgotten for a refusal after it', async () => {
    const { user, keep, store } = await open();
    await begin(user, 61);
    keep.mockRejectedValueOnce(lost());
    await press(user, 'Keep for 61 months');
    await within(dialog()).findByText(/^No answer came/);
    keep.mockRejectedValueOnce(new ApiError('forbidden', 'x'));
    await press(user, 'Keep for 61 months');
    await within(dialog()).findByText('You may not change this any more.');
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await gone();
    await store.keep(61);
    expect(
      await screen.findByRole('button', { name: 'Keep for 61 months…' }, { timeout: 8000 }),
    ).toBeInTheDocument();
  });

  it('a refusal, when the dialog is closed already, is told on the page', async () => {
    const { user, keep } = await open();
    await begin(user, 61);
    let refuse: () => void = () => undefined;
    keep.mockImplementationOnce(
      () =>
        new Promise((_, no) => {
          refuse = () => {
            no(new ApiError('forbidden', 'x'));
          };
        }),
    );
    await press(user, 'Keep for 61 months');
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await gone();
    act(refuse);
    expect(await screen.findByText('It wasn’t changed.')).toBeInTheDocument();
  });

  it('a lost one beside somebody else’s change: says both', async () => {
    const { user, keep, store } = await open();
    await begin(user, 61);
    keep.mockImplementationOnce(async () => {
      await store.keep(84);
      throw lost();
    });
    await press(user, 'Keep for 61 months');
    await within(dialog()).findByText(
      /^It has changed meanwhile: it is kept for 84 months now\. No answer came, so it may still/,
    );
  });

  it('a late one, when the dialog is closed already, is told on the page', async () => {
    const { user, keep, store } = await open();
    await begin(user, 61);
    let answer: () => void = () => undefined;
    const late = new Promise<void>((r) => (answer = r));
    keep.mockImplementationOnce(async (months) => {
      await late;
      return store.keep(months);
    });
    await press(user, 'Keep for 61 months');
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await gone();
    await act(async () => {
      answer();
      await Promise.resolve();
    });
    expect(await screen.findByText('The audit log is kept for 61 months now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep for 61 months…' })).toBeInTheDocument();
  });

  it('a late one about a time that isn’t chosen any more asks nothing', async () => {
    const { user, keep, store } = await open();
    await begin(user, 13);
    let answer: () => void = () => undefined;
    const late = new Promise<void>((r) => (answer = r));
    keep.mockImplementationOnce(async (months) => {
      await late;
      return store.keep(months);
    });
    await press(user, 'Keep for 13 months');
    await choose(user, 25);
    await act(async () => {
      answer();
      await Promise.resolve();
    });
    await press(user, 'Keep for 25 months');
    await within(dialog()).findByText(/^All entries from before 19 Oct 2024/);
    expect(keep.mock.calls.every(([, confirm]) => confirm === undefined)).toBe(true);
  });

  it('an old one never stands for how it is now', async () => {
    const { user, keep, store } = await open();
    await begin(user, 61);
    keep.mockImplementationOnce(async (months) => {
      const then = await store.keep(months);
      await store.keep(84);
      return then;
    });
    await press(user, 'Keep for 61 months');
    await gone();
    expect(await screen.findByText('The audit log is kept for 84 months now.')).toBeInTheDocument();
  });
});

describe('unit:audit-keep: the way back', () => {
  it('is there after a reload, for every administrator, and brings the entries back into the list', async () => {
    const { user } = await open({
      query: '?from=2025-09-01T00:00:00Z&to=2025-10-01T00:00:00Z&refresh=off',
      before: (s) => elsewhere(s, 13),
    });
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    expect(screen.queryByText(/is kept for/)).toBeNull();
    await screen.findByText(/^Nothing was done between|^Nothing/);
    await user.click(screen.getByRole('button', { name: 'Bring them back…' }));
    expect(
      await screen.findByText('Choose a longer time to bring back what is hidden.'),
    ).toBeInTheDocument();
    await choose(user, 37);
    expect(dialog()).toHaveTextContent(/Shows again what was hidden/);
    await press(user, 'Keep for 37 months');
    await gone();
    expect(await screen.findByText('Renamed the folder Archive')).toBeInTheDocument();
    expect(screen.queryByText(HIDDEN)).toBeNull();
    // The button that opened it is gone.
    expect(screen.getByRole('button', { name: 'Keep for 37 months…' })).toHaveFocus();
  });

  it('follows what others do when the page is refreshed, with the list', async () => {
    const { user, store, list } = await open({ query: OLD });
    await screen.findByRole('button', { name: 'Keep for 37 months…' });
    await screen.findByText('Renamed the folder Archive');
    await elsewhere(store, 13);
    const before = list.mock.calls.length;
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    expect(await screen.findByText(HIDDEN)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText('Renamed the folder Archive')).toBeNull();
    });
    expect(list.mock.calls.length).toBeGreaterThan(before);
  });

  it('is there for as long as the server says, whatever the time is here', async () => {
    const over = (p: AuditKept) => ({ ...p, backUntil: new Date(T - 86_400_000).toISOString() });
    await open({
      before: async (s, read) => {
        read.mockResolvedValue(over(await s.kept()));
      },
    });
    expect(await screen.findByRole('button', { name: 'Bring them back…' })).toBeInTheDocument();
  });

  it('hides and shows the entry of the address too', async () => {
    const { user, store, router } = await open();
    await screen.findByRole('button', { name: KEEP });
    const old = { fromMs: Date.UTC(2025, 8, 1), toMs: Date.UTC(2025, 9, 1) };
    const [e] = (await store.list(NO_AUDIT_FILTER, old)).items;
    await act(() =>
      router.navigate(`/t/demo/admin/audit?from=now-30d&to=now&refresh=off&entry=${e?.id ?? ''}`),
    );
    const linked = await screen.findByRole('region', { name: 'The entry of this address' });
    await within(linked).findByText('Renamed the folder Archive');
    await elsewhere(store, 13);
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await within(linked).findByText(/^It isn’t there/);
    expect(within(linked).queryByText('Renamed the folder Archive')).toBeNull();
    await store.keep(37);
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await within(linked).findByText('Renamed the folder Archive');
  });
});

describe('unit:audit-keep: who may', () => {
  it('has no button without retention.write, and asks for nothing', async () => {
    const { kept } = await open({ permissions: ['audit.read'] });
    await screen.findByRole('button', { name: 'Export' });
    expect(screen.queryByRole('button', { name: /^(Keep for|How long)/ })).toBeNull();
    expect(kept).not.toHaveBeenCalled();
  });

  it('says so when it isn’t allowed any more: on the change, and on reading', async () => {
    const { user, keep, kept } = await open();
    await begin(user, 61);
    keep.mockRejectedValueOnce(new ApiError('forbidden', 'x'));
    await press(user, 'Keep for 61 months');
    await within(dialog()).findByText('You may not change this any more.');
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await gone();
    close();
    kept.mockRejectedValue(new ApiError('forbidden', 'x'));
    const other = await open({
      before: (_, read) => read.mockRejectedValue(new ApiError('forbidden', 'x')),
    });
    await other.user.click(await screen.findByRole('button', { name: 'How long it is kept…' }));
    expect(await screen.findByText('You may not change this any more.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Keep for/ })).toBeDisabled();
  });

  it('can be tried again when it can’t be read', async () => {
    const { user, kept } = await open({
      before: (_, read) => read.mockRejectedValue(new ApiError('unavailable', 'x')),
    });
    await user.click(await screen.findByRole('button', { name: 'How long it is kept…' }));
    await screen.findByText('How long the log is kept can’t be read now.');
    kept.mockRestore();
    await user.click(within(dialog()).getByRole('button', { name: 'Retry' }));
    expect(await within(dialog()).findByRole('button', { name: /^37 months/ })).toBeInTheDocument();
  });
});
