/**
 * `unit:tokens-page` (#60 §8): service accounts, everybody's tokens and one's own. Above all, where the text of a token is: in the dialog
 * that shows it, and nowhere else.
 */
import type { QueryClient } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { OWN_PASSWORD, StubUsers } from '../../api/stub/users';
import type { TokenMade } from '../../api/tokens';
import { ApiError } from '../../api/types';
import { hasUnsaved } from '../../state/unsaved';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../test/renderApp';
import { seedWith } from '../../test/seeds';

const PATH = '/t/demo/admin/users';
let close = (): void => undefined;

class Api extends StubApi {
  constructor(readonly people: StubUsers) {
    super(seedWith());
  }
  override users(): Promise<StubUsers> {
    return Promise.resolve(this.people);
  }
}

async function open(view: '' | 'accounts' | 'tokens' = 'accounts', people = stub()) {
  const app = renderApp(`${PATH}${view === '' ? '' : `?view=${view}`}`, { api: new Api(people) });
  close = app.view.unmount;
  await screen.findByRole('table');
  return { ...app, people, store: people.tokens };
}
const stub = () => new StubUsers(() => T, 'u-ada');
const row = (name: string): HTMLElement => screen.getByRole('row', { name: new RegExp(name) });
const dialog = (name: string) => screen.findByRole('dialog', { name });
const button = (d: HTMLElement, name: string) => within(d).getByRole('button', { name });
const ownField = (d: HTMLElement) => within(d).queryByLabelText('Your own password');
type Hand = Awaited<ReturnType<typeof open>>['user'];

async function choose(user: Hand, who: string, item: string) {
  await user.click(screen.getByRole('button', { name: `Actions for ${who}` }));
  await user.click(await screen.findByRole('menuitem', { name: item }));
}
/** Fills in the dialog of a new token and sends it. */
async function make(user: Hand, name: string, password = OWN_PASSWORD) {
  const d = await dialog('New token');
  await user.type(within(d).getByLabelText('Name'), name);
  await user.type(within(d).getByLabelText('Your own password'), password);
  await user.click(button(d, 'Make token'));
  return d;
}
const gone = () =>
  waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });
const changed = (messageKey: string, pointer = '/password') =>
  new ApiError('invalid', 'x', { fields: [{ pointer, messageKey }] });

/** Everything that outlives a dialog. */
function everywhere(client: QueryClient): string {
  const cache = client.getQueryCache().getAll();
  return [
    document.documentElement.outerHTML,
    ...[...document.querySelectorAll('input, textarea')].map((x) => (x as HTMLInputElement).value),
    JSON.stringify(cache.map((q) => [q.queryKey, q.state])),
    JSON.stringify(client.getMutationCache().getAll()),
    ...[localStorage, sessionStorage].map((s) => JSON.stringify(Object.entries(s))),
    location.href,
    JSON.stringify(history.state),
    getSelection()?.toString() ?? '',
  ].join('\n');
}

beforeEach(installResizeObserver);
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

describe('unit:tokens-page, the text of a token', () => {
  it('is in the dialog that shows it and nowhere else, then or afterwards', async () => {
    const said = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) =>
      vi.spyOn(console, k),
    );
    const { user, store, queryClient, router } = await open();
    const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const add = vi.spyOn(store, 'add');
    await choose(user, 'terraform', 'New token…');
    await make(user, 'staging');
    const shown = await screen.findByLabelText('The token staging');
    const { secret } = (await add.mock.results[0]?.value) as TokenMade;
    expect(shown.textContent).toBe(secret);
    expect(secret).toMatch(/^pulsus_sa_[0-9A-Za-z]{49}$/);
    // Selected, so that it can be copied by hand; and the page beneath knows the token, not its text.
    expect(getSelection()?.toString()).toBe(secret);
    expect(
      JSON.stringify(
        queryClient
          .getQueryCache()
          .getAll()
          .map((q) => q.state),
      ),
    ).not.toContain(secret);
    expect(hasUnsaved()).toBe(true);
    expect(JSON.stringify(router.state)).not.toContain(secret);
    const d = await dialog('Copy the token now');
    expect(within(d).getByLabelText('The id for X-Pulsus-User')).toHaveTextContent('s-terraform');
    await user.click(button(d, 'Copy token'));
    expect(copied).toHaveBeenCalledExactlyOnceWith(secret);
    await user.click(button(d, 'Done'));
    await gone();
    expect(everywhere(queryClient)).not.toContain(secret);
    expect(everywhere(queryClient)).not.toContain(OWN_PASSWORD);
    expect(everywhere(queryClient)).toContain('0001'); // its last 4
    expect(JSON.stringify(said.map((s) => s.mock.calls))).not.toContain(secret);
    expect(hasUnsaved()).toBe(false);
  });

  it('leaving without having copied it asks first, by every way out', async () => {
    const { user, queryClient } = await open();
    await choose(user, 'terraform', 'New token…');
    await make(user, 'staging');
    const d = await dialog('Copy the token now');
    const secret = within(d).getByLabelText('The token staging').textContent;
    const asks = () => within(d).queryByText(/You haven’t copied the token/);
    expect(asks()).toBeNull();
    await user.keyboard('{Escape}');
    expect(asks()).toBeInTheDocument();
    expect(d).toHaveTextContent(secret);
    expect(button(d, 'Go back')).toHaveFocus();
    await user.click(button(d, 'Go back'));
    expect(asks()).toBeNull();
    await user.click(button(d, 'Done'));
    expect(asks()).toBeInTheDocument();
    await user.click(button(d, 'Close without it'));
    await gone();
    expect(everywhere(queryClient)).not.toContain(secret);
  });

  it('Back doesn’t take it along until it is copied', async () => {
    const { user, router } = await open();
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(screen.getByRole('radio', { name: 'All tokens' }));
    await user.click(screen.getByRole('radio', { name: 'Service accounts' }));
    await screen.findByRole('button', { name: 'Actions for terraform' });
    await choose(user, 'terraform', 'New token…');
    await make(user, 'staging');
    const d = await dialog('Copy the token now');
    await act(() => router.navigate(-1));
    expect(locationOf(router)).toContain('view=accounts');
    expect(within(d).getByText(/You haven’t copied the token/)).toBeInTheDocument();
    expect(d).toBeInTheDocument();
  });

  it('copying the id afterwards holds it again, until the token is copied anew', async () => {
    const { user } = await open();
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await choose(user, 'terraform', 'New token…');
    await make(user, 'staging');
    const d = await dialog('Copy the token now');
    await user.click(button(d, 'Copy the id'));
    expect(await within(d).findByText('The id was copied.')).toBeInTheDocument();
    await user.click(button(d, 'Copy token'));
    expect(await within(d).findByText(/^Copied/)).toBeInTheDocument();
    expect(hasUnsaved()).toBe(false);
    await user.click(button(d, 'Copy the id'));
    expect(await within(d).findByText(/The id is in the clipboard now/)).toBeInTheDocument();
    expect(within(d).queryByText(/^Copied/)).toBeNull();
    expect(hasUnsaved()).toBe(true);
    await user.click(button(d, 'Done'));
    expect(within(d).getByText(/The clipboard has something else now/)).toBeInTheDocument();
    await user.click(button(d, 'Go back'));
    await user.click(button(d, 'Copy token'));
    await within(d).findByText(/^Copied/);
    await user.click(button(d, 'Done'));
    await gone();
  });

  it('by hand only the whole token counts, and a part of it takes its place in the clipboard', async () => {
    const { user } = await open();
    await choose(user, 'terraform', 'New token…');
    await make(user, 'staging');
    const d = await dialog('Copy the token now');
    const shown = within(d).getByLabelText('The token staging');
    const copy = (what: Node) => {
      act(() => {
        getSelection()?.selectAllChildren(what);
        document.activeElement?.dispatchEvent(new Event('copy', { bubbles: true }));
      });
    };
    copy(shown.lastElementChild as Element);
    expect(within(d).queryByText(/^Copied/)).toBeNull();
    copy(shown);
    expect(within(d).getByText(/^Copied/)).toBeInTheDocument();
    copy(shown.lastElementChild as Element);
    expect(within(d).queryByText(/^Copied/)).toBeNull();
    await user.click(button(d, 'Done'));
    expect(within(d).getByText(/The clipboard has something else now/)).toBeInTheDocument();
  });

  it('without a clipboard it is selected, and copying it by hand counts', async () => {
    const { user } = await open();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await choose(user, 'terraform', 'New token…');
    await make(user, 'staging');
    const d = await dialog('Copy the token now');
    await user.click(button(d, 'Copy token'));
    expect(await within(d).findByText(/doesn’t allow copying/)).toBeInTheDocument();
    const shown = within(d).getByLabelText('The token staging');
    expect(getSelection()?.toString()).toBe(shown.textContent);
    act(() => {
      shown.dispatchEvent(new Event('copy', { bubbles: true }));
    });
    await user.click(button(d, 'Done'));
    await gone();
  });

  it('can’t be left while it is on its way; a lost answer is explained', async () => {
    const people = stub();
    let fail: (e: Error) => void = () => undefined;
    vi.spyOn(people.tokens, 'add').mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    const { user } = await open('accounts', people);
    await choose(user, 'terraform', 'New token…');
    const d = await make(user, 'staging');
    await user.keyboard('{Escape}');
    expect(d).toBeInTheDocument();
    act(() => {
      fail(new ApiError('network', 'the BFF could not be reached'));
    });
    expect(await within(d).findByText(/a token may have been made/)).toBeInTheDocument();
  });
});

describe('unit:tokens-page, a new token', () => {
  it('Viewer and the server’s own lifetime are chosen; the longest one is the server’s too', async () => {
    const people = stub();
    const list = await people.tokens.all();
    vi.spyOn(people.tokens, 'all').mockResolvedValue({ ...list, defaultDays: 60, maxDays: 120 });
    const add = vi.spyOn(people.tokens, 'add');
    const { user } = await open('accounts', people);
    await choose(user, 'deploy', 'New token…');
    const d = await dialog('New token');
    expect(within(d).getByRole('radio', { name: 'Viewer' })).toBeChecked();
    const times = within(d).getByRole('radiogroup', { name: 'Expires after' });
    expect(
      within(times)
        .getAllByRole('radio')
        .map((x) => x.textContent),
    ).toEqual(['30 days', '60 days', '90 days', '120 days']);
    expect(within(times).getByRole('radio', { name: '60 days' })).toBeChecked();
    expect(d).toHaveTextContent('It stops on 18 Jan 2027');
    await user.click(within(times).getByRole('radio', { name: '120 days' }));
    expect(d).toHaveTextContent('It stops on 19 Mar 2027');
    // No role above its owner's.
    expect(within(d).queryByRole('radio', { name: 'Admin' })).toBeNull();
    expect(d).toHaveTextContent('Its owner is Editor');
    await user.click(within(d).getByRole('radio', { name: 'Editor' }));
    await make(user, 'ci');
    await screen.findByLabelText('The token ci');
    expect(add.mock.lastCall).toEqual([
      's-deploy',
      { name: 'ci', role: 'editor', expiresInDays: 120, password: OWN_PASSWORD },
    ]);
  });

  it('needs a name and one’s own password, in a field that no browser fills in', async () => {
    const { user, store } = await open();
    const add = vi.spyOn(store, 'add');
    await choose(user, 'terraform', 'New token…');
    const d = await dialog('New token');
    expect(within(d).getByLabelText('Name')).toHaveFocus();
    await user.click(button(d, 'Make token'));
    expect(d).toHaveTextContent('Enter a name of 1 to 80 characters.');
    await user.type(within(d).getByLabelText('Name'), 'ci');
    await user.click(button(d, 'Make token'));
    expect(d).toHaveTextContent('Enter your own password.');
    const field = ownField(d) as HTMLInputElement;
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute('autocomplete', 'new-password');
    expect([...(field.form?.elements ?? [])].filter((x) => x.localName === 'input')).toEqual([
      field,
    ]);
    expect(add).not.toHaveBeenCalled();
    await user.type(field, 'wrong{Enter}');
    expect(await within(d).findByText('That isn’t your password.')).toBeInTheDocument();
    await user.clear(field);
    await user.type(field, `${OWN_PASSWORD}{Enter}`);
    await screen.findByLabelText('The token ci');
  });

  it('the owner’s role was lowered meanwhile: nothing is made, and only what is left is offered', async () => {
    const { user, store } = await open();
    await choose(user, 'terraform', 'New token…');
    const d = await dialog('New token');
    await user.click(within(d).getByRole('radio', { name: 'Admin' }));
    await act(async () => {
      await store.editAccount('s-terraform', '1', { role: 'editor' });
    });
    await make(user, 'ci');
    expect(await within(d).findByText(/its owner’s role is lower by now/)).toBeInTheDocument();
    await waitFor(() => {
      expect(within(d).queryByRole('radio', { name: 'Admin' })).toBeNull();
    });
    expect(within(d).getByRole('radio', { name: 'Editor' })).toBeChecked();
  });
});

describe('unit:tokens-page, service accounts', () => {
  it('lists them with role, live tokens and last use; a row opens to its tokens', async () => {
    const { user } = await open();
    const names = screen.getAllByRole('row').map((r) => r.getAttribute('data-account'));
    expect(names.slice(1)).toEqual(['deploy', 'on-call bot', 'terraform', 'old importer']);
    expect(row('terraform')).toHaveTextContent(/Admin.*2 live tokens.*9 days left.*13 min/);
    expect(row('deploy')).toHaveTextContent(/Editor.*1 live token.*Never/);
    expect(row('on-call bot')).toHaveTextContent('No live token');
    expect(row('old importer')).toHaveTextContent('Disabled');
    const opener = screen.getByRole('button', { name: 'terraform' });
    expect(opener).toHaveAttribute('aria-expanded', 'false');
    await user.click(opener);
    expect(opener).toHaveAttribute('aria-expanded', 'true');
    const plan = row('plan');
    expect(plan).toHaveTextContent(/pulsus_sa_…x7Qf.*made by Ada Admin/);
    expect(plan).toHaveTextContent(/Viewer.*9 days left.*13 min.*192\.0\.2\.17/);
    expect(row('production')).toHaveTextContent(/until 20 Jan 2027/);
    expect(screen.getByText('s-terraform')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'deploy' }));
    expect(row('first try')).toHaveTextContent('Revoked 15 Nov');
    await user.click(screen.getByRole('button', { name: 'Actions for first try' }));
    const does = (await screen.findAllByRole('menuitem')).map((m) => m.textContent);
    expect(does).toEqual(['Show in the audit log']);
    await user.keyboard('{Escape}');
    await user.type(screen.getByRole('searchbox', { name: 'Search service accounts' }), 'terra');
    expect(screen.getByText('1 service account')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'deploy' })).toBeNull();
  });

  it('adds one, which opens and says that it needs a token', async () => {
    const { user, store } = await open();
    const add = vi.spyOn(store, 'addAccount');
    await user.click(screen.getByRole('button', { name: 'Add service account' }));
    const d = await dialog('Add service account');
    expect(within(d).getByRole('radio', { name: 'Viewer' })).toBeChecked();
    expect(ownField(d)).toBeNull(); // it can do nothing yet
    await user.click(button(d, 'Add'));
    expect(d).toHaveTextContent('Enter a name of 1 to 100 characters.');
    await user.type(within(d).getByLabelText('Name'), 'reports{Enter}');
    expect(await screen.findByText('reports was added. Now it needs a token.')).toBeInTheDocument();
    expect(add).toHaveBeenCalledWith('reports', 'viewer');
    expect(await screen.findByText(/It has no tokens yet/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'New token…' }));
    expect(await dialog('New token')).toHaveTextContent('reports');
  });

  it('a name that somebody has: nothing is written, and the dialog goes on to that one', async () => {
    const { user } = await open();
    await user.click(screen.getByRole('button', { name: 'Add service account' }));
    let d = await dialog('Add service account');
    await user.type(within(d).getByLabelText('Name'), 'Terraform{Enter}');
    expect(await within(d).findByText(/has this name already/)).toBeInTheDocument();
    await user.click(button(d, 'Show it'));
    await gone();
    expect(screen.getByRole('button', { name: 'terraform' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await user.click(screen.getByRole('button', { name: 'Add service account' }));
    d = await dialog('Add service account');
    await user.type(within(d).getByLabelText('Name'), 'old importer{Enter}');
    expect(await within(d).findByText(/A disabled service account/)).toBeInTheDocument();
    await user.click(button(d, 'Enable it…'));
    d = await dialog('Enable service account');
    expect(d).toHaveTextContent('old importer can have tokens again, as Viewer at most');
    await user.click(button(d, 'Enable'));
    expect(await screen.findByText('old importer was enabled.')).toBeInTheDocument();
  });

  it('somebody else changed it: it says what, writes nothing, and goes on from there', async () => {
    const { user, store } = await open();
    const edit = vi.spyOn(store, 'editAccount');
    await choose(user, 'deploy', 'Edit…');
    const d = await dialog('Edit service account');
    await act(async () => {
      await store.editAccount('s-deploy', '1', { role: 'viewer' });
    });
    await user.type(within(d).getByLabelText('Name'), 'er');
    await user.click(button(d, 'Save'));
    expect(await within(d).findByText(/The role is now Viewer/)).toBeInTheDocument();
    expect(within(d).getByRole('radio', { name: 'Viewer' })).toBeChecked();
    expect(within(d).getByLabelText('Name')).toHaveValue('deployer');
    await user.click(button(d, 'Save'));
    expect(await screen.findByText('deployer was changed.')).toBeInTheDocument();
    expect(edit.mock.lastCall).toEqual(['s-deploy', '2', { name: 'deployer' }]);
  });

  it('a higher role asks for one’s own password only when a live token does more by it', async () => {
    const people = stub();
    await people.tokens.editAccount('s-deploy', '1', { role: 'viewer' }); // it has an Editor's token
    const { user, store } = await open('accounts', people);
    const edit = vi.spyOn(store, 'editAccount');
    await choose(user, 'on-call bot', 'Edit…');
    let d = await dialog('Edit service account');
    await user.click(within(d).getByRole('radio', { name: 'Admin' }));
    expect(ownField(d)).toBeNull(); // no token
    await user.click(button(d, 'Save'));
    await gone();
    await choose(user, 'deploy', 'Edit…');
    d = await dialog('Edit service account');
    expect(ownField(d)).toBeNull();
    await user.click(within(d).getByRole('radio', { name: 'Editor' }));
    await user.click(button(d, 'Save'));
    expect(d).toHaveTextContent('Enter your own password.');
    await user.type(ownField(d) as HTMLElement, OWN_PASSWORD);
    await user.click(button(d, 'Save'));
    await gone();
    const role = { role: 'editor', password: OWN_PASSWORD };
    expect(edit.mock.lastCall).toEqual(['s-deploy', '2', role]);
  });

  it('asks for the password too when only the server knows that it is needed', async () => {
    const { user, store } = await open();
    vi.spyOn(store, 'editAccount').mockRejectedValueOnce(changed('password.required'));
    await choose(user, 'old importer', 'Enable…');
    const d = await dialog('Enable service account');
    expect(ownField(d)).toBeNull();
    await user.click(button(d, 'Enable'));
    expect(await within(d).findByLabelText('Your own password')).toHaveFocus();
    await user.keyboard(`${OWN_PASSWORD}{Enter}`);
    expect(await screen.findByText('old importer was enabled.')).toBeInTheDocument();
  });

  it('disabling says what ends with it', async () => {
    const { user } = await open();
    await choose(user, 'terraform', 'Disable…');
    const d = await dialog('Disable service account');
    expect(d).toHaveTextContent('This ends 2 live tokens for good');
    await user.click(button(d, 'Disable'));
    await waitFor(() => {
      expect(row('terraform')).toHaveTextContent('Disabled');
    });
    await user.click(screen.getByRole('button', { name: 'terraform' }));
    await waitFor(() => {
      expect(row('production')).toHaveTextContent('Revoked');
    });
  });
});

describe('unit:tokens-page, all tokens', () => {
  it('has everybody’s, finds the maker, and revokes a person’s too', async () => {
    const { user, store } = await open('tokens');
    const names = () => screen.getAllByRole('row').map((r) => r.getAttribute('data-token'));
    expect(names().slice(1)).toEqual(['plan', 'laptop', 'production', 'pipeline', 'first try']);
    expect(row('laptop')).toHaveTextContent(/pulsus_pat_…Hk2m.*Ben Falk.*Person/);
    expect(screen.queryByRole('button', { name: /New token/ })).toBeNull();
    await user.type(screen.getByRole('searchbox', { name: 'Search tokens' }), 'ben falk');
    expect(names().slice(1)).toEqual(['laptop', 'pipeline']); // his own, and what he made
    await choose(user, 'laptop', 'Revoke…');
    const d = await dialog('Revoke token');
    expect(d).toHaveTextContent('Last used 16 Nov 13:03, from 2001:db8::4e.');
    await user.click(button(d, 'Revoke'));
    expect(await screen.findByText('The token laptop was revoked.')).toBeInTheDocument();
    expect(row('laptop')).toHaveTextContent('Revoked');
    expect((await store.all()).items.find((t) => t.name === 'laptop')?.state).toBe('revoked');
  });

  it('a token above its owner’s role shows what it may do now', async () => {
    const people = stub();
    await people.tokens.editAccount('s-terraform', '1', { role: 'viewer' });
    await open('tokens', people);
    expect(row('production')).toHaveTextContent(/Viewer.*Admin at most/);
    expect(row('plan')).not.toHaveTextContent('at most');
  });

  it('says whose it is in words: a person’s or a service account’s', async () => {
    const { user } = await open('tokens');
    await choose(user, 'laptop', 'Revoke…');
    expect(await dialog('Revoke token')).toHaveTextContent(/Ben Falk\s*Person/);
    await user.keyboard('{Escape}');
    await gone();
    await choose(user, 'plan', 'Revoke…');
    expect(await dialog('Revoke token')).toHaveTextContent(/terraform\s*Service account/);
  });

  it('no administrator any more: nothing is done, and the session is read again', async () => {
    const { user, store, queryClient } = await open('tokens');
    const no = new ApiError('forbidden', 'x');
    for (const [who, item, title, name] of [
      ['plan', 'Revoke…', 'Revoke token', 'Revoke'],
      ['deploy', 'Disable…', 'Disable service account', 'Disable'],
      ['deploy', 'New token…', 'New token', 'Make token'],
    ] as const) {
      const reread = vi.spyOn(queryClient, 'invalidateQueries');
      if (who === 'deploy') {
        await user.click(screen.getByRole('radio', { name: 'Service accounts' }));
        await screen.findByRole('button', { name: 'deploy' });
      }
      vi.spyOn(store, 'revoke').mockRejectedValueOnce(no);
      vi.spyOn(store, 'editAccount').mockRejectedValueOnce(no);
      vi.spyOn(store, 'add').mockRejectedValueOnce(no);
      await choose(user, who, item);
      const d = await dialog(title);
      if (title === 'New token') await make(user, 'ci');
      else await user.click(button(d, name));
      expect(
        await within(d).findByText(/you aren’t an administrator any more/),
      ).toBeInTheDocument();
      expect(reread).toHaveBeenCalledWith({ queryKey: ['session'] });
      vi.restoreAllMocks();
      await user.keyboard('{Escape}');
      await gone();
    }
  });

  it('one that is gone says so', async () => {
    const { user, store } = await open('tokens');
    vi.spyOn(store, 'revoke').mockRejectedValueOnce(new ApiError('notFound', 'x'));
    await choose(user, 'plan', 'Revoke…');
    const d = await dialog('Revoke token');
    await user.click(button(d, 'Revoke'));
    expect(await within(d).findByText(/doesn’t exist any more/)).toBeInTheDocument();
  });
});

describe('unit:tokens-page, the views', () => {
  it('are in the address, and Back goes to the last one', async () => {
    const { user, router } = await open('');
    expect(screen.getByRole('radio', { name: 'People' })).toBeChecked();
    await user.click(screen.getByRole('radio', { name: 'Service accounts' }));
    expect(await screen.findByRole('button', { name: 'terraform' })).toBeInTheDocument();
    expect(locationOf(router)).toMatch(/admin\/users\?.*view=accounts/);
    await user.click(screen.getByRole('radio', { name: 'All tokens' }));
    await screen.findByText('laptop');
    await act(() => router.navigate(-2));
    expect(await screen.findByRole('row', { name: /Cleo/ })).toBeInTheDocument();
    expect(locationOf(router)).not.toContain('view=');
  });

  it.each(['accounts', 'tokens'])('while sign-in is off, %s point to the command', async (view) => {
    const off = new ApiError('conflict', 'x', { detail: { hint: { reason: 'sign_in.off' } } });
    const people = stub();
    vi.spyOn(people.tokens, 'accounts').mockRejectedValue(off);
    vi.spyOn(people.tokens, 'all').mockRejectedValue(off);
    const app = renderApp(`${PATH}?view=${view}`, { api: new Api(people) });
    close = app.view.unmount;
    expect(await screen.findByText('Sign-in is off')).toBeInTheDocument();
    expect(screen.getByText(/pulsus-dash service-accounts add/)).toBeInTheDocument();
    expect(screen.getByText(/pulsus-dash tokens add/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: /Add service account/ })).toBeNull();
  });

  it('without any it says what they are for', async () => {
    const people = stub();
    vi.spyOn(people.tokens, 'accounts').mockResolvedValue([]);
    const app = renderApp(`${PATH}?view=accounts`, { api: new Api(people) });
    close = app.view.unmount;
    expect(await screen.findByText('No service accounts yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add service account' })).toBeInTheDocument();
  });
});

describe('unit:tokens-page, after a new password for somebody', () => {
  it('lists the live tokens that they made for service accounts, each to revoke', async () => {
    const { user, store } = await open('');
    await choose(user, 'Ben Falk', 'New temporary password…');
    const reset = await dialog('New temporary password');
    expect(reset).toHaveTextContent('Their own access tokens end');
    await user.type(within(reset).getByLabelText('Your own password'), OWN_PASSWORD);
    await user.click(button(reset, 'Make password'));
    const d = await dialog('Temporary password');
    const made = within(d).getByRole('list', { name: /Tokens that Ben Falk made/ });
    expect(within(made).getAllByRole('listitem')).toHaveLength(1);
    expect(made).toHaveTextContent(/pipeline.*pulsus_sa_…R9aT.*deploy/);
    await user.click(within(made).getByRole('button', { name: 'Revoke pipeline…' }));
    await user.click(button(await dialog('Revoke token'), 'Revoke'));
    await waitFor(() => {
      expect(made).toHaveTextContent('Revoked');
    });
    // The password is still there.
    expect(screen.getByLabelText('Temporary password of Ben Falk')).toBeInTheDocument();
    const after = (await store.all()).items;
    expect(after.find((t) => t.name === 'pipeline')?.state).toBe('revoked');
    expect(after.find((t) => t.name === 'laptop')?.state).toBe('revoked'); // his own, by the server
  });
});

describe('unit:tokens-page, the temporary password', () => {
  it('Back doesn’t take it along while a token is being revoked over it', async () => {
    const { user, router } = await open('');
    await user.click(screen.getByRole('radio', { name: 'All tokens' }));
    await user.click(screen.getByRole('radio', { name: 'People' }));
    await screen.findByRole('button', { name: 'Actions for Ben Falk' });
    await choose(user, 'Ben Falk', 'New temporary password…');
    const reset = await dialog('New temporary password');
    await user.type(within(reset).getByLabelText('Your own password'), `${OWN_PASSWORD}{Enter}`);
    await user.click(await screen.findByRole('button', { name: 'Revoke pipeline…' }));
    await dialog('Revoke token');
    await act(() => router.navigate(-1));
    expect(locationOf(router)).not.toContain('view=');
    expect(document.querySelector('[aria-label="Temporary password of Ben Falk"]')).not.toBeNull();
    await user.click(button(await dialog('Revoke token'), 'Cancel'));
    await user.click(await screen.findByRole('button', { name: 'Done' }));
    await gone();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Actions for Ben Falk' })).toHaveFocus();
    });
  });
});

describe('unit:my-tokens', () => {
  const start = async (canSignOut = true, people = stub()) => {
    const api = new Api(people);
    if (!canSignOut) vi.spyOn(api, 'getSession').mockResolvedValue(await signedOff());
    const app = renderApp('/t/demo/boards', { api });
    close = app.view.unmount;
    await app.user.click(await screen.findByRole('button', { name: /user menu/ }));
    await screen.findByRole('menu');
    return { ...app, store: people.tokens };
  };
  const signedOff = async () => ({ ...(await new StubApi().getSession()), canSignOut: false });

  it('makes one that acts as the person, and revokes it, in one dialog', async () => {
    const { user, store, queryClient } = await start();
    const add = vi.spyOn(store, 'addMine');
    const everybody = vi.spyOn(store, 'all');
    await user.click(screen.getByRole('menuitem', { name: 'Access tokens…' }));
    await screen.findByText('You have no tokens.');
    const d = await dialog('Access tokens');
    await user.click(button(d, 'New token…'));
    const n = await dialog('New token');
    expect(n).toHaveTextContent('opens your Personal boards too');
    await make(user, 'my assistant');
    const once = await dialog('Copy the token now');
    const secret = within(once).getByLabelText('The token my assistant').textContent;
    expect(secret).toMatch(/^pulsus_pat_/);
    expect(add).toHaveBeenCalledWith({
      name: 'my assistant',
      role: 'viewer',
      expiresInDays: 90,
      password: OWN_PASSWORD,
    });
    await user.click(button(once, 'Done'));
    await user.click(button(once, 'Close without it'));
    const list = await within(d).findByRole('list');
    expect(list).toHaveTextContent(/my assistant.*pulsus_pat_…0001.*Viewer.*Never used/);
    await user.click(button(d, 'Revoke my assistant…'));
    await user.click(button(await dialog('Revoke token'), 'Revoke'));
    await waitFor(() => {
      expect(list).toHaveTextContent('Revoked');
    });
    expect(everybody).not.toHaveBeenCalled();
    await user.click(button(d, 'Close'));
    await gone();
    expect(everywhere(queryClient)).not.toContain(secret);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /user menu/ })).toHaveFocus();
    });
  });

  it('isn’t offered while sign-in is off', async () => {
    await start(false);
    expect(screen.queryByRole('menuitem', { name: 'Access tokens…' })).toBeNull();
  });

  it('a new password of one’s own says how many go on, and leads to them', async () => {
    const people = stub();
    await people.tokens.addMine({ name: 'assistant', role: 'viewer', password: OWN_PASSWORD });
    const { user } = await start(true, people);
    vi.stubGlobal('fetch', () => Promise.resolve(new Response(null, { status: 204 })));
    await user.click(screen.getByRole('menuitem', { name: 'Change password…' }));
    const d = await dialog('Change password');
    await user.type(await within(d).findByLabelText('Current password'), 'old one');
    await user.type(within(d).getByLabelText('New password'), 'a new long one');
    await user.type(within(d).getByLabelText('New password again'), 'a new long one{Enter}');
    expect(await screen.findByText(/You have 1 live token\. They go on/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Access tokens…' }));
    expect(await dialog('Access tokens')).toHaveTextContent('assistant');
    vi.unstubAllGlobals();
  });
});
