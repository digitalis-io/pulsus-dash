/** `unit:users-page` (#60): what administrators see and can do, what the server refuses, and the password shown once. */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { OWN_PASSWORD, StubUsers } from '../../api/stub/users';
import { ApiError } from '../../api/types';
import type { User, UsersApi } from '../../api/users';
import { hasUnsaved } from '../../state/unsaved';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { renderApp, T } from '../../test/renderApp';
import { seedWith } from '../../test/seeds';
import { refusalOf } from './usersModel';

const PATH = '/t/demo/admin/users';
let close = (): void => undefined;

class Api extends StubApi {
  constructor(readonly store: UsersApi) {
    super(seedWith());
  }
  override users(): Promise<StubUsers> {
    return Promise.resolve(this.store as StubUsers);
  }
}

async function open(store: UsersApi = new StubUsers(() => T, 'u-ada')) {
  const app = renderApp(PATH, { api: new Api(store) });
  close = app.view.unmount;
  await screen.findByRole('table');
  return { ...app, store };
}
const row = (name: string): HTMLElement => screen.getByRole('row', { name: new RegExp(name) });
const dialog = () => screen.findByRole('dialog');
const ownField = (d: HTMLElement) => within(d).queryByLabelText('Your own password');
type Hand = Awaited<ReturnType<typeof open>>['user'];
/** Presses a button of the open dialog, with one's own password. */
async function prove(user: Hand, button: string): Promise<void> {
  const d = await dialog();
  await user.type(within(d).getByLabelText('Your own password'), OWN_PASSWORD);
  await user.click(within(d).getByRole('button', { name: button }));
}

async function choose(user: Awaited<ReturnType<typeof open>>['user'], who: string, item: string) {
  await user.click(screen.getByRole('button', { name: `Actions for ${who}` }));
  await user.click(await screen.findByRole('menuitem', { name: item }));
}

beforeEach(() => {
  installResizeObserver();
  // Dates leave out the present year, and the present day: it is the day after.
  vi.useFakeTimers({ toFake: ['Date'], now: T + 86_400_000 });
});
afterEach(() => {
  close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('unit:users-page', () => {
  it('lists everybody with role, state and last sign-in, who is disabled at the end', async () => {
    const { user } = await open();
    const names = screen.getAllByRole('row').map((r) => r.getAttribute('data-user'));
    expect(names.slice(1).map((n) => n?.split('@')[0])).toEqual(['ada', 'ben', 'cleo', 'dora']);
    expect(within(row('Ada')).getByText('You')).toBeInTheDocument();
    expect(within(row('Ada')).getByText('Last administrator')).toBeInTheDocument();
    expect(row('Cleo')).toHaveTextContent(/Responder.*Temporary password.*until 21 Nov 13:03/);
    expect(row('Dora')).toHaveTextContent('Disabled');
    await user.type(screen.getByRole('searchbox', { name: 'Search users' }), 'edit');
    expect(screen.getAllByRole('row')).toHaveLength(2);
    expect(row('Ben')).toBeInTheDocument();
    expect(screen.getByText('1 user')).toBeInTheDocument();
  });

  it('adds a user and shows the password once, nowhere else', async () => {
    const copied = vi.fn<(t: string) => Promise<void>>(() => Promise.resolve());
    const { user, queryClient } = await open();
    vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(copied);
    await user.click(screen.getByRole('button', { name: 'Add user' }));
    const d = await dialog();
    await user.click(within(d).getByRole('button', { name: 'Add user' }));
    expect(d).toHaveTextContent('Enter an e-mail');
    await user.type(within(d).getByLabelText('E-mail'), 'BEN@example.org');
    await user.type(within(d).getByLabelText('Name'), 'Edie Stone');
    await user.type(within(d).getByLabelText('Your own password'), OWN_PASSWORD);
    expect(hasUnsaved()).toBe(true);
    await user.click(within(d).getByRole('radio', { name: 'Editor' }));
    await user.click(within(d).getByRole('button', { name: 'Add user' }));
    await waitFor(() => {
      expect(d).toHaveTextContent('Somebody has this e-mail already');
    });
    await user.clear(within(d).getByLabelText('E-mail'));
    await user.type(within(d).getByLabelText('E-mail'), 'edie@example.org');
    await user.keyboard('{Enter}');
    const secret = await screen.findByLabelText('Temporary password of Edie Stone');
    const password = secret.textContent;
    expect(password).toMatch(/^stub0001/);
    expect(hasUnsaved()).toBe(true);
    // Escape doesn't lose it.
    await user.keyboard('{Escape}');
    expect(secret).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copied).toHaveBeenCalledWith(password);
    expect(await screen.findByText('Copied')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(row('Edie')).toHaveTextContent('Temporary password');
    expect(document.body.textContent).not.toContain(password);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state),
      ),
    ).not.toContain(password);
    expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
    expect(hasUnsaved()).toBe(false);
  });

  it('Back doesn’t take the password along, shown or on its way', async () => {
    const store = new StubUsers(() => T, 'u-ada');
    const reset = store.reset.bind(store);
    let go = (): void => undefined;
    vi.spyOn(store, 'reset').mockImplementation(async (id, etag, password) => {
      await new Promise<void>((done) => {
        go = done;
      });
      return reset(id, etag, password);
    });
    const { user, router, view } = renderApp('/t/demo/admin', { api: new Api(store) });
    close = view.unmount;
    await user.click(await screen.findByRole('link', { name: 'Manage users' }));
    await screen.findByRole('table');
    await choose(user, 'Ben Falk', 'New temporary password…');
    await prove(user, 'Make password');
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe(PATH);
    act(() => {
      go();
    });
    const secret = await screen.findByLabelText('Temporary password of Ben Falk');
    await act(() => router.navigate(-1));
    expect(router.state.location.pathname).toBe(PATH);
    expect(secret).toBeInTheDocument();
    expect(await screen.findByText(/still here so that it isn’t lost/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await act(() => router.navigate(-1));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe('/t/demo/admin');
    });
  });

  it('sends the e-mail as it was typed', async () => {
    const { user, store } = await open();
    const add = vi.spyOn(store, 'add');
    await user.click(screen.getByRole('button', { name: 'Add user' }));
    const d = await dialog();
    expect(within(d).getByLabelText('E-mail')).toHaveAttribute('type', 'text');
    await user.type(within(d).getByLabelText('E-mail'), 'edie@münchen.example');
    await user.type(within(d).getByLabelText('Name'), 'Edie Stone');
    await user.type(within(d).getByLabelText('Your own password'), `${OWN_PASSWORD}{Enter}`);
    await screen.findByLabelText('Temporary password of Edie Stone');
    expect(add.mock.lastCall?.[0].email).toBe('edie@münchen.example');
  });

  it('without a clipboard the password is selected', async () => {
    const { user } = await open();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await choose(user, 'Ben Falk', 'New temporary password…');
    await prove(user, 'Make password');
    await user.click(await screen.findByRole('button', { name: 'Copy' }));
    expect(await screen.findByText(/doesn’t allow copying/)).toBeInTheDocument();
    expect(getSelection()?.toString()).toBe(
      screen.getByLabelText('Temporary password of Ben Falk').textContent,
    );
  });

  it('the last administrator can only be renamed, and reads why', async () => {
    const { user } = await open();
    await user.click(screen.getByRole('button', { name: 'Actions for Ada Admin' }));
    const menu = await screen.findByRole('menu');
    for (const name of [/^New temporary password…/, /^Disable…/]) {
      const item = within(menu).getByRole('menuitem', { name });
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveAccessibleDescription(/no other active administrator/);
    }
    await user.click(within(menu).getByRole('menuitem', { name: 'Edit…' }));
    const d = await dialog();
    expect(within(d).getByRole('radio', { name: 'Viewer' })).toBeDisabled();
    expect(d).toHaveTextContent('no other active administrator');
    await user.type(within(d).getByLabelText('Name'), 'a');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Ada Admina was changed.')).toBeInTheDocument();
  });

  it('somebody else changed the user: it says what, writes nothing, and goes on from there', async () => {
    const { user, store } = await open();
    const edit = vi.spyOn(store, 'edit');
    await choose(user, 'Ben Falk', 'Edit…');
    const d = await dialog();
    await act(async () => {
      await store.edit('u-ben', '1', { role: 'viewer' });
    });
    await user.type(within(d).getByLabelText('Name'), 'e');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(d).toHaveTextContent('The role is now Viewer.');
    });
    // The role follows; the name this person typed stays.
    expect(within(d).getByRole('radio', { name: 'Viewer' })).toBeChecked();
    expect(within(d).getByLabelText('Name')).toHaveValue('Ben Falke');
    await user.click(within(d).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Ben Falke was changed.')).toBeInTheDocument();
    expect(edit.mock.lastCall).toEqual(['u-ben', '2', { name: 'Ben Falke' }]);
    expect(row('Ben')).toHaveTextContent('Viewer');
  });

  it('gives access only with one’s own password, which no browser is asked to fill in', async () => {
    const { user, store } = await open();
    const add = vi.spyOn(store, 'add');
    await user.click(screen.getByRole('button', { name: 'Add user' }));
    const d = await dialog();
    const field = () => ownField(d) as HTMLElement;
    expect(field()).toHaveAttribute('type', 'password');
    expect(field()).toHaveAttribute('autocomplete', 'new-password');
    expect(
      d.querySelector('[autocomplete="username"], [autocomplete="current-password"]'),
    ).toBeNull();
    // No other field is in its form, or a browser saves it as the new person's.
    const { form } = field() as HTMLInputElement;
    expect([...(form?.elements ?? [])].filter((x) => x.localName === 'input')).toEqual([field()]);
    expect(field()).toHaveAccessibleDescription(/It is asked for whenever somebody gets access/);
    await user.type(within(d).getByLabelText('E-mail'), 'edie@example.org');
    await user.type(within(d).getByLabelText('Name'), 'Edie Stone');
    await user.click(within(d).getByRole('button', { name: 'Add user' }));
    expect(d).toHaveTextContent('Enter your own password.');
    expect(field()).toHaveFocus();
    expect(field()).toHaveAccessibleDescription(/Enter your own password/);
    expect(field()).toHaveAccessibleDescription(/It is asked for/);
    expect(add).not.toHaveBeenCalled();
    await user.type(field(), 'wrong');
    await user.click(within(d).getByRole('button', { name: 'Add user' }));
    await waitFor(() => {
      expect(d).toHaveTextContent('That isn’t your password.');
    });
    await user.clear(field());
    await user.type(field(), OWN_PASSWORD);
    await user.click(within(d).getByRole('button', { name: 'Add user' }));
    await screen.findByLabelText('Temporary password of Edie Stone');
    expect(add.mock.lastCall?.[0]).toMatchObject({ role: 'viewer', password: OWN_PASSWORD });
    expect(document.body.innerHTML).not.toContain(OWN_PASSWORD);
  });

  it('asks for whatever gives access, or takes an administrator’s away, and for nothing else', async () => {
    const { user, store } = await open();
    const edit = vi.spyOn(store, 'edit');
    const pick = (d: HTMLElement, role: string) =>
      user.click(within(d).getByRole('radio', { name: role }));
    await choose(user, 'Ben Falk', 'Edit…');
    let d = await dialog();
    expect(ownField(d)).toBeNull();
    await pick(d, 'Admin');
    await user.type(ownField(d) as HTMLElement, OWN_PASSWORD);
    // It is gone with the field, and doesn't come back with it.
    await pick(d, 'Responder');
    expect(ownField(d)).toBeNull();
    await pick(d, 'Admin');
    expect(ownField(d)).toHaveValue('');
    await prove(user, 'Save');
    await screen.findByText('Ben Falk was changed.');
    expect(edit.mock.lastCall?.[2]).toEqual({ role: 'admin', password: OWN_PASSWORD });

    await choose(user, 'Ben Falk', 'Edit…');
    d = await dialog();
    expect(ownField(d)).toBeNull(); // his name
    await pick(d, 'Editor');
    expect(ownField(d)).toBeInTheDocument(); // an administrator's access
    await user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await choose(user, 'Ben Falk', 'Disable…');
    expect(ownField(await dialog())).toBeInTheDocument();
    await prove(user, 'Disable');
    await waitFor(() => {
      expect(row('Ben')).toHaveTextContent('Disabled');
    });
    expect(edit.mock.lastCall?.[2]).toEqual({ active: false, password: OWN_PASSWORD });
    await choose(user, 'Cleo Marsh', 'Disable…');
    d = await dialog();
    expect(ownField(d)).toBeNull();
    await user.click(within(d).getByRole('button', { name: 'Disable' }));
    await waitFor(() => {
      expect(row('Cleo')).toHaveTextContent('Disabled');
    });
    expect(edit.mock.lastCall?.[2]).toEqual({ active: false });
  });

  it('before somebody gets access back it says that somebody else replaced their password', async () => {
    const before = await open();
    await choose(before.user, 'Dora Lind', 'Enable…');
    expect(await dialog()).toHaveTextContent('with the password from before');
    close();
    const doras = new StubUsers(() => T, 'u-ada');
    await doras.reset('u-dora', '1', OWN_PASSWORD);
    const { user } = await open(doras);
    expect(row('Dora')).toHaveTextContent(/Disabled.*Password reset by you 19 Nov 13:03/);
    await choose(user, 'Dora Lind', 'Enable…');
    const d = await dialog();
    expect(d).not.toHaveTextContent('password from before');
    expect(d).toHaveTextContent('with a temporary password: the one they were given last');
    expect(d).toHaveTextContent(
      /replaced by you on 19 Nov 20\d\d, 13:03.*, while they were disabled/,
    );
    // The dialog begins with the field, so the warning is read with it.
    expect(ownField(d)).toHaveFocus();
    expect(ownField(d)).toHaveAccessibleDescription(/replaced by you on/);
    await prove(user, 'Enable');
    await waitFor(() => {
      expect(row('Dora')).not.toHaveTextContent('Disabled');
    });
    close();

    // Ben was an administrator, got a new password after that, and has chosen his own since.
    const store = new StubUsers(() => T, 'u-ada');
    const list = await store.list();
    vi.spyOn(store, 'list').mockResolvedValue(
      list.map((u) =>
        u.id === 'u-ben'
          ? { ...u, passwordResetAt: '2026-11-17T09:30:00Z', resetWhileAway: true }
          : u,
      ),
    );
    const again = await open(store);
    expect(row('Ben')).toHaveTextContent(/Active.*Password reset/);
    await choose(again.user, 'Ben Falk', 'Edit…');
    const e = await dialog();
    expect(e).not.toHaveTextContent('replaced by somebody else');
    await again.user.click(within(e).getByRole('radio', { name: 'Admin' }));
    expect(e).toHaveTextContent(
      /replaced by somebody else on .*since they were last an administrator/,
    );
    expect(ownField(e)).toHaveAccessibleDescription(/replaced by somebody else on/);
  });

  it('asks for the password too when only the server knows that it is needed', async () => {
    const store = new StubUsers(() => T, 'u-ada');
    const { user } = await open(store);
    await choose(user, 'Ben Falk', 'Disable…');
    // Another administrator has made him one meanwhile, and the server goes by that.
    vi.spyOn(store, 'edit').mockRejectedValueOnce(
      new ApiError('invalid', 'x', {
        fields: [{ pointer: '/password', messageKey: 'password.required' }],
      }),
    );
    const d = await dialog();
    await user.click(within(d).getByRole('button', { name: 'Disable' }));
    expect(await within(d).findByLabelText('Your own password')).toHaveFocus();
    await prove(user, 'Disable');
    await waitFor(() => {
      expect(row('Ben')).toHaveTextContent('Disabled');
    });
  });

  it('disables after a question, and enables again', async () => {
    const { user } = await open();
    await choose(user, 'Ben Falk', 'Disable…');
    const d = await dialog();
    expect(d).toHaveTextContent('is signed out everywhere');
    await user.click(within(d).getByRole('button', { name: 'Disable' }));
    await waitFor(() => {
      expect(row('Ben')).toHaveTextContent('Disabled');
    });
    await choose(user, 'Ben Falk', 'Enable…');
    await prove(user, 'Enable');
    await waitFor(() => {
      expect(row('Ben')).toHaveTextContent('Active');
    });
  });

  it('can’t be left while the answer with the password is on its way; a lost one is explained', async () => {
    const store = new StubUsers(() => T, 'u-ada');
    let fail: (e: Error) => void = () => undefined;
    vi.spyOn(store, 'reset').mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const { user } = await open(store);
    await choose(user, 'Ben Falk', 'New temporary password…');
    const d = await dialog();
    await prove(user, 'Make password');
    await user.keyboard('{Escape}');
    expect(d).toBeInTheDocument();
    act(() => {
      fail(new ApiError('network', 'the BFF could not be reached'));
    });
    expect(await within(d).findByText(/may or may not have been done/)).toBeInTheDocument();
  });

  it('the boards of somebody who left: only a disabled person’s, to Shared or deleted, each asked first', async () => {
    const store = new StubUsers(() => T, 'u-ada');
    const { user, queryClient } = await open(store);
    const tree = vi.spyOn(queryClient, 'invalidateQueries');
    expect(row('Dora')).toHaveTextContent('2 Personal boards');
    await user.click(screen.getByRole('button', { name: 'Actions for Ben Falk' }));
    expect(await screen.findByRole('menuitem', { name: 'Disable…' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /boards/ })).toBeNull();
    await user.keyboard('{Escape}');

    await choose(user, 'Dora Lind', 'Move their boards to Shared…');
    let d = await dialog();
    expect(d).toHaveTextContent(
      '2 Personal boards of Dora Lind become the folder “From Dora Lind”',
    );
    await user.click(within(d).getByRole('button', { name: 'Move to Shared' }));
    expect(
      await screen.findByText(
        '2 Personal boards are in Shared now, in the folder “From Dora Lind”.',
      ),
    ).toBeInTheDocument();
    for (const key of ['boardTree', 'boards', 'starred', 'recent', 'alertRules']) {
      expect(tree).toHaveBeenCalledWith({ queryKey: [key] });
    }
    expect(row('Dora')).not.toHaveTextContent('Personal');
    await user.click(screen.getByRole('button', { name: 'Actions for Dora Lind' }));
    expect(await screen.findByRole('menuitem', { name: 'Enable…' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /boards/ })).toBeNull();
    await user.keyboard('{Escape}');
    close();

    const other = new StubUsers(() => T, 'u-ada');
    const remove = vi.spyOn(other, 'deleteBoards');
    const again = await open(other);
    await choose(again.user, 'Dora Lind', 'Delete their boards…');
    d = await dialog();
    await again.user.click(within(d).getByRole('button', { name: 'Cancel' }));
    expect(remove).not.toHaveBeenCalled();
    await choose(again.user, 'Dora Lind', 'Delete their boards…');
    // Somebody enables her meanwhile: the boards are hers again.
    await other.edit('u-dora', '1', { active: true, password: OWN_PASSWORD });
    d = await dialog();
    await again.user.click(within(d).getByRole('button', { name: 'Delete' }));
    expect(await within(d).findByText(/They are enabled now/)).toBeInTheDocument();
    await again.user.click(within(d).getByRole('button', { name: 'Delete' }));
    expect(await within(d).findByText(/the boards are theirs/)).toBeInTheDocument();
    expect((await other.list()).find((u) => u.id === 'u-dora')?.personalBoards).toBe(2);
  });

  it('somebody else was faster: the dialog says that nothing is left, and offers nothing', async () => {
    const store = new StubUsers(() => T, 'u-ada');
    const { user } = await open(store);
    await choose(user, 'Dora Lind', 'Move their boards to Shared…');
    await store.deleteBoards('u-dora', '1');
    const d = await dialog();
    await user.click(within(d).getByRole('button', { name: 'Move to Shared' }));
    expect(await within(d).findByText(/no Personal boards any more/)).toBeInTheDocument();
    expect(within(d).getByRole('button', { name: 'Move to Shared' })).toBeDisabled();
    expect(d).not.toHaveTextContent('0 Personal boards');
    await expect(store.shareBoards('u-dora', '2')).rejects.toMatchObject({
      detail: { hint: { reason: 'users.no_boards' } },
    });
  });

  it('only a busy server has certainly done nothing', () => {
    const e = (reason?: string) =>
      new ApiError(
        'unavailable',
        'x',
        reason === undefined ? {} : { detail: { hint: { reason } } },
      );
    expect(refusalOf(e('sign_in.busy'), null, true).text).toMatch(/^Not done: the server is busy/);
    expect(refusalOf(e('sign_in.throttled'), null, true).text).toMatch(/^Not done: too many wrong/);
    const held = new ApiError('unknown', 'x', {
      detail: { hint: { reason: 'sign_in.throttled', retryAfter: '840' } },
    });
    expect(refusalOf(held, null, true).text).toBe(
      'Not done: too many wrong passwords. Try again in 14 minutes.',
    );
    expect(refusalOf(e(), null, true).text).toMatch(
      /may or may not have been done, and a password/,
    );
    expect(refusalOf(e(), null, false).text).toMatch(/may or may not have been done\./);
  });

  it('while sign-in is off it only says so', async () => {
    const off = new ApiError('conflict', 'sign-in is off', {
      detail: { hint: { reason: 'sign_in.off' } },
    });
    const store = { list: (): Promise<readonly User[]> => Promise.reject(off) };
    const { view } = renderApp(PATH, { api: new Api(store as unknown as UsersApi) });
    close = view.unmount;
    expect(await screen.findByText('Sign-in is off')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add user' })).toBeNull();
  });

  it('is reached from the Admin page, with sign-in on', async () => {
    const { view, user, router } = renderApp('/t/demo/admin');
    close = view.unmount;
    await user.click(await screen.findByRole('link', { name: 'Manage users' }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(PATH);
    });
    expect(screen.getByRole('link', { name: 'Admin', current: 'page' })).toBeInTheDocument();
  });

  it('with sign-in off the Admin page is as it was', async () => {
    const seed = seedWith();
    seed.session.canSignOut = false;
    const { view } = renderApp('/t/demo/admin', { api: new StubApi(seed) });
    close = view.unmount;
    expect(await screen.findByText('Sign-in is not configured')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Manage users' })).toBeNull();
  });
});
