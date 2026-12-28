/** `unit:leave-under-tokens` (#60): a dialog of tokens over a page with unsaved changes hides none of its questions. */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { OWN_PASSWORD } from '../api/stub/users';
import { engineWrapper } from '../test/boardTestKit';
import { fakeEngine } from '../test/fakeEngine';
import { installResizeObserver } from '../test/fakeResizeObserver';
import { renderApp } from '../test/renderApp';

vi.mock('../editor/editor', () => import('../test/fakeEditor'));
vi.mock('../editor/logqlEditor', () => import('../test/fakeLogqlEditor'));
vi.setConfig({ testTimeout: 60_000 });

beforeEach(installResizeObserver);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const PAGES = {
  board: '/t/demo/board/b-1',
  rule: '/t/demo/alerts/rules/new?from=now-1h&to=now&refresh=off',
} as const;
type Page = keyof typeof PAGES;

/** The page with a change on it, and one's own tokens open over it. */
async function start(page: Page) {
  const api = new StubApi();
  const tokens = await api.tokens();
  await tokens.addMine({ name: 'assistant', role: 'viewer', password: OWN_PASSWORD });
  const app = renderApp('/t/demo/boards', { api, wrapper: engineWrapper(fakeEngine()) });
  const { user, router } = app;
  await screen.findByRole('button', { name: /user menu/ });
  await act(() => router.navigate(PAGES[page]));
  if (page === 'board') {
    await user.click(await screen.findByRole('button', { name: 'Edit board' }));
    await user.click(await screen.findByRole('button', { name: 'Add section' }));
  } else {
    await user.type(await screen.findByRole('textbox', { name: 'Title' }), 'Mine');
  }
  await user.click(screen.getByRole('button', { name: /user menu/ }));
  await user.click(await screen.findByRole('menuitem', { name: 'Access tokens…' }));
  await screen.findByRole('button', { name: 'Revoke assistant…' });
  return { ...app, at: () => router.state.location.pathname };
}
type App = Awaited<ReturnType<typeof start>>;

const form = async ({ user }: App) => {
  await user.click(screen.getByRole('button', { name: 'New token…' }));
  return screen.findByRole('dialog', { name: 'New token' });
};
const made = async (app: App) => {
  const d = await form(app);
  await app.user.type(within(d).getByLabelText('Name'), 'laptop');
  await app.user.type(within(d).getByLabelText('Your own password'), `${OWN_PASSWORD}{Enter}`);
  return screen.findByRole('dialog', { name: 'Copy the token now' });
};
const OVER = {
  'New token': form,
  'the token, copied': async (app: App) => {
    vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const d = await made(app);
    await app.user.click(within(d).getByRole('button', { name: 'Copy token' }));
    await within(d).findByText(/^Copied/);
  },
  Revoke: async ({ user }: App) => {
    await user.click(screen.getByRole('button', { name: 'Revoke assistant…' }));
    await screen.findByRole('dialog', { name: 'Revoke token' });
  },
} as const;
const question = () => screen.queryByRole('dialog', { name: 'Discard unsaved changes?' });

describe('unit:leave-under-tokens', () => {
  it.each(
    (['board', 'rule'] as const).flatMap((page) =>
      (Object.keys(OVER) as (keyof typeof OVER)[]).map((over) => [page, over] as const),
    ),
  )('a changed %s asks before Back takes it, under %s', async (page, over) => {
    const app = await start(page);
    const path = app.at();
    await OVER[over](app);
    await act(() => app.router.navigate(-1));
    expect(app.at()).toBe(path);
    await app.user.click(
      within(question() as HTMLElement).getByRole('button', { name: 'Keep editing' }),
    );
    expect(app.at()).toBe(path);
    await act(() => app.router.navigate(-1));
    await app.user.click(
      within(question() as HTMLElement).getByRole('button', { name: 'Discard changes' }),
    );
    await waitFor(() => {
      expect(app.at()).toBe('/t/demo/boards');
    });
  });

  it('while the token isn’t copied the page isn’t even asked', async () => {
    const app = await start('board');
    const d = await made(app);
    await act(() => app.router.navigate(-1));
    expect(app.at()).toBe(PAGES.board);
    expect(question()).toBeNull();
    expect(within(d).getByText(/You haven’t copied the token/)).toBeInTheDocument();
  });
});
