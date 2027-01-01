// unit:saved-late (T09-022): an answer belongs to the place that it was asked for at. When the page has gone on it changes nothing
// there: no name, no query, no refusal, no focus. On every query page.
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../api/types';
import { routeModules } from '../../../app/routeModules';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { installLogsLayout } from '../../../test/logsPageKit';
import {
  all,
  box,
  edit,
  etagOf,
  go,
  hold,
  inLine,
  LANGS,
  LEE,
  lineText,
  lose,
  nameIn,
  noDialog,
  openList,
  openOne,
  openPage,
  openSave,
  ready,
  rowIn,
  save,
  savedApi,
  says,
  shows,
  specOf,
  textOf,
  TEXTS,
  typeIn,
  undo,
  type Lang,
  type Page,
  type Seed,
} from '../../../test/savedKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));
vi.mock('../../../editor/logqlEditor', () => import('../../../test/fakeLogqlEditor'));
vi.mock('../../../editor/traceqlEditor', () => import('../../../test/fakeTraceqlEditor'));

let restore: () => void = () => undefined;
beforeEach(() => {
  localStorage.clear();
  installResizeObserver();
  restore = installLogsLayout();
});
afterEach(() => {
  cleanup();
  restore();
  localStorage.clear();
});

const seeds = (lang: Lang): Seed[] => [
  { uid: 'a', title: 'Alpha', spec: specOf(lang, TEXTS[lang].a) },
  { uid: 'b', title: 'Beta', area: 'shared', spec: specOf(lang, TEXTS[lang].b) },
];
/** The page of A, and on it another query, which ran. */
async function onto(lang: Lang) {
  const s = await savedApi({ seeds: seeds(lang) });
  const p = await openPage(lang, s, TEXTS[lang].a, `&saved=a.${await etagOf(s, 'a')}`);
  await says('Alpha · Personal');
  await edit(lang, p, TEXTS[lang].other);
  return { s, p, was: p.saved() };
}
/** Saves what is there as a new one. */
async function asNew(p: Page, lang: Lang, d: HTMLElement): Promise<void> {
  const other = within(d).queryByRole('radio', { name: 'Save as a new one' });
  if (other !== null) await p.user.click(other);
  await p.user.clear(nameIn(d));
  await p.user.type(nameIn(d), `New ${lang}`);
  await save(p.user, d);
}
const settled = (): Promise<void> =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
/** Goes to the boards, whose code stays on its way until `come`. */
function toBoards(p: Page): { readonly come: () => Promise<void> } {
  let come = (): void => undefined;
  const wait = new Promise<void>((done) => (come = done));
  const real = routeModules.boards;
  vi.spyOn(routeModules, 'boards').mockImplementationOnce(async () => {
    await wait;
    return real();
  });
  act(() => {
    void p.router.navigate(boardsOf(p));
  });
  expect(p.router.state.navigation.location?.pathname).toBe('/t/demo/boards');
  return {
    come: async () => {
      come();
      await waitFor(() => {
        expect(p.router.state.navigation.state).toBe('idle');
      });
    },
  };
}
/** Another page, by a link of the app: with the time, so that it is a step of its own in the browser's history. */
const boardsOf = (p: Page): string => {
  const out = new URLSearchParams(
    ['from', 'to', 'refresh'].map((k) => [k, p.params().get(k) ?? '']),
  );
  return `/t/demo/boards?${out.toString()}`;
};
const elsewhere = (p: Page, tenant: string): string => {
  const { pathname, search } = p.router.state.location;
  return pathname.replace('/t/demo/', `/t/${tenant}/`) + search;
};

describe.each(LANGS)('unit:saved-late %s: saving', (lang) => {
  const { a, b, other } = TEXTS[lang];

  it.each(['before', 'after'] as const)(
    'Back %s the press of Save: the page is of A still, and nothing can write over the new one',
    async (when) => {
      const { s, p, was } = await onto(lang);
      const answer = when === 'after' ? hold(s, 'create') : null;
      const d = await openSave(p.user);
      if (when === 'before') await go(p, -1);
      await asNew(p, lang, d);
      if (when === 'after') await go(p, -1);
      await answer?.go();
      await noDialog();
      await settled();
      expect([p.text(), p.saved()]).toEqual([a, was]);
      expect(lineText()).toBe('Alpha · Personal');
      expect(await all(s, lang)).toContain(`New ${lang} (personal): ${other}`);
      // What is changed from here is A.
      await edit(lang, p, `${b} `);
      await p.user.click(await inLine('Save changes'));
      await says('Alpha · Personal');
      expect(await all(s, lang)).toContain(`New ${lang} (personal): ${other}`);
      // And neither step has got the name.
      undo();
      await shows(p, a);
      expect(p.saved()).toMatch(/^a\./);
    },
  );

  it('Back and Forward again: it is the place that was saved, and has the name', async () => {
    const { p } = await onto(lang);
    const d = await openSave(p.user);
    await go(p, -1);
    await go(p, 1);
    await asNew(p, lang, d);
    await noDialog();
    await says(`New ${lang} · Personal`);
    expect(p.text()).toBe(other);
  });

  it('Back to the same text of another name: that name stays', async () => {
    const s = await savedApi({
      seeds: [...seeds(lang), { uid: 'twin', title: 'Twin', spec: specOf(lang, a) }],
    });
    const p = await openPage(lang, s);
    await openOne(p.user, 'Alpha');
    await openOne(p.user, 'Twin');
    await says('Twin · Personal');
    const d = await openSave(p.user);
    await go(p, -1);
    await says('Alpha · Personal');
    await asNew(p, lang, d);
    await noDialog();
    await settled();
    expect(lineText()).toBe('Alpha · Personal');
    expect(p.saved()).toMatch(/^a\./);
  });

  it('Back to the same text of another look: it gets no name', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    const look = { promql: 'vis=bars', logql: 'dir=forward', traceql: 'by=name' }[lang];
    const { pathname, search } = p.router.state.location;
    // In the order in which the page writes it.
    await go(
      p,
      pathname + (lang === 'promql' ? `${search}&${look}` : search.replace('&q=', `&${look}&q=`)),
    );
    const d = await openSave(p.user);
    await go(p, -1);
    await asNew(p, lang, d);
    await noDialog();
    await settled();
    expect([lineText(), p.saved()]).toEqual([null, null]);
  });

  it('another tenant with the same text: it gets no name', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    const answer = hold(s, 'create');
    const d = await openSave(p.user);
    await asNew(p, lang, d);
    await go(p, elsewhere(p, 'sandbox'));
    await answer.go();
    await settled();
    expect(p.router.state.location.pathname).toContain('/t/sandbox/');
    expect([p.text(), p.saved(), lineText()]).toEqual([a, null, null]);
  });

  it('what is changed in the dialog goes to what was opened, whatever Back leads to', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s);
    await openOne(p.user, 'Alpha');
    await openOne(p.user, 'Beta');
    await edit(lang, p, other);
    const answer = hold(s, 'update');
    const d = await openSave(p.user);
    await save(p.user, d);
    await go(p, -2);
    await answer.go();
    await noDialog();
    await says('Alpha · Personal');
    expect(p.text()).toBe(a);
    expect(await all(s, lang)).toEqual([`Alpha (personal): ${a}`, `Beta (shared): ${other}`]);
    // The state after the change is that of B, wherever it is.
    await go(p, 1);
    await says('Beta · Shared · changed since');
    await p.user.click(await inLine('Save changes'));
    await says('Beta · Shared');
    expect(textOf(await s.store.get('b'))).toBe(b);
  });
});

describe.each(LANGS)('unit:saved-late %s: opening', (lang) => {
  const { a, b, other } = TEXTS[lang];

  it('Back while one is opened: the page stays where Back has led', async () => {
    const { s, p, was } = await onto(lang);
    const d = await openList(p.user);
    const row = await rowIn(d, 'Beta');
    const answer = hold(s, 'get');
    await p.user.click(row);
    await go(p, -1);
    await answer.go();
    await settled();
    expect([p.text(), p.saved()]).toEqual([a, was]);
    expect(
      screen.getByRole('textbox', { name: /QL query$|^The query in TraceQL$/, hidden: true }),
    ).toHaveValue(a);
    // Pressed again it opens, from here.
    await p.user.click(await rowIn(d, 'Beta'));
    await noDialog();
    await says('Beta · Shared');
    expect(p.text()).toBe(b);
    undo();
    await shows(p, a);
  });

  it('Escape while one is opened: it isn’t', async () => {
    const { s, p, was } = await onto(lang);
    const d = await openList(p.user);
    const row = await rowIn(d, 'Beta');
    const answer = hold(s, 'get');
    await p.user.click(row);
    // The dialog is still going when the answer comes.
    const anims = [{ playState: 'running', finished: new Promise(() => undefined) }];
    Object.defineProperty(Element.prototype, 'getAnimations', {
      configurable: true,
      value: () => anims,
    });
    await p.user.keyboard('{Escape}');
    await answer.go();
    await settled();
    Reflect.deleteProperty(Element.prototype, 'getAnimations');
    expect([p.text(), p.saved()]).toEqual([other, was]);
  });

  it('it has the time range of the page as it is when the answer comes', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, a);
    const { pathname, search } = p.router.state.location;
    await go(p, pathname + search.replace(/from=[^&]*&to=[^&]*/, 'from=now-3h&to=now'));
    const d = await openList(p.user);
    const row = await rowIn(d, 'Beta');
    const answer = hold(s, 'get');
    await p.user.click(row);
    const range = p.params().get('from');
    await go(p, -1);
    expect(p.params().get('from')).not.toBe(range);
    await answer.go();
    await shows(p, b);
    expect(p.params().get('from')).not.toBe(range);
  });
});

describe.each(LANGS)('unit:saved-late %s: the line', (lang) => {
  const { a, b, other } = TEXTS[lang];

  it('a page that is left stays left', async () => {
    const { s, p } = await onto(lang);
    const answer = hold(s, 'update');
    await p.user.click(await inLine('Save changes'));
    await go(p, '/t/demo/boards');
    await answer.go();
    await settled();
    expect(p.router.state.location.pathname).toBe('/t/demo/boards');
  });

  it('a page is left as soon as another one is asked for, however slowly its code comes', async () => {
    const { s, p } = await onto(lang);
    const answer = hold(s, 'update');
    await p.user.click(await inLine('Save changes'));
    const boards = toBoards(p);
    await answer.go();
    await settled();
    await boards.come();
    expect(p.router.state.location.pathname).toBe('/t/demo/boards');
    expect(await all(s, lang)).toContain(`Alpha (personal): ${other}`);
  });

  it('so it is for a new one: it is saved, and the page is left', async () => {
    const { s, p } = await onto(lang);
    const answer = hold(s, 'create');
    const d = await openSave(p.user);
    await asNew(p, lang, d);
    const boards = toBoards(p);
    await answer.go();
    await settled();
    await boards.come();
    expect(p.router.state.location.pathname).toBe('/t/demo/boards');
    expect(await all(s, lang)).toContain(`New ${lang} (personal): ${other}`);
  });

  it.each(['before', 'after'] as const)(
    'left, and back %s the answer: the next change goes on from one’s own',
    async (when) => {
      const { s, p } = await onto(lang);
      const answer = hold(s, 'update');
      await p.user.click(await inLine('Save changes'));
      await go(p, boardsOf(p));
      if (when === 'after') await answer.go();
      await go(p, -1);
      await ready(lang);
      if (when === 'before') await answer.go();
      await says('Alpha · Personal');
      await edit(lang, p, b);
      await says('Alpha · Personal · changed since');
      await p.user.click(await inLine('Save changes'));
      await says('Alpha · Personal');
      expect(screen.queryByText(/^Somebody changed it/)).toBeNull();
      expect(textOf(await s.store.get('a'))).toBe(b);
      expect(p.saved()).toBe(`a.${await etagOf(s, 'a')}`);
    },
  );

  it('left after an answer that was lost, and back: it goes on from what was sent', async () => {
    const { s, p } = await onto(lang);
    lose(s, 'update');
    await p.user.click(await inLine('Save changes'));
    await screen.findByText(/^No answer came/);
    await go(p, boardsOf(p));
    await go(p, -1);
    await ready(lang);
    await edit(lang, p, b);
    await p.user.click(await inLine('Save changes'));
    await says('Alpha · Personal');
    expect(textOf(await s.store.get('a'))).toBe(b);
  });

  it('left, and somebody else changed it since: refused, theirs stays', async () => {
    const { s, p } = await onto(lang);
    const answer = hold(s, 'update');
    await p.user.click(await inLine('Save changes'));
    await go(p, boardsOf(p));
    await answer.go();
    // From another tab, say.
    const etag = await etagOf(s, 'a');
    await s.store.update('a', etag, { spec: specOf(lang, 'theirs') });
    await go(p, -1);
    await ready(lang);
    await edit(lang, p, b);
    await p.user.click(await inLine('Save changes'));
    expect(await screen.findByText(/^Somebody changed it/)).toBeInTheDocument();
    expect(textOf(await s.store.get('a'))).toBe('theirs');
  });

  it('a refusal is about the state that was sent, not about what was opened since', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, b, `&saved=b.${await etagOf(s, 'b')}`);
    await says('Beta · Shared');
    await edit(lang, p, other);
    const etag = await etagOf(s, 'b');
    await s.as(LEE, () => s.store.update('b', etag, { spec: specOf(lang, 'theirs') }));
    const answer = hold(s, 'update');
    await p.user.click(await inLine('Save changes'));
    await openOne(p.user, 'Beta');
    await shows(p, 'theirs');
    await answer.go();
    await settled();
    expect(screen.queryByText(/^Somebody changed it/)).toBeNull();
    await edit(lang, p, a);
    await p.user.click(await inLine('Save changes'));
    await says('Beta · Shared');
    expect(textOf(await s.store.get('b'))).toBe(a);
  });

  it('it doesn’t take the focus from where somebody types', async () => {
    const { s, p } = await onto(lang);
    const answer = hold(s, 'update');
    await p.user.click(await inLine('Save changes'));
    act(() => {
      box(lang).focus();
    });
    await answer.go();
    await says('Alpha · Personal');
    await settled();
    expect(box(lang)).toHaveFocus();
  });

  it('a slow read from before a rename doesn’t bring the old name back', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const answer = hold(s, 'get');
    const p = await openPage(lang, s, a, '&saved=a.1');
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    await p.user.click(await screen.findByRole('button', { name: 'More for “Alpha”' }));
    await p.user.click(await screen.findByRole('menuitem', { name: 'Rename…' }));
    await p.user.keyboard('{Control>}a{/Control}Omega{Enter}');
    await rowIn(d, 'Omega');
    await answer.go();
    await settled();
    expect(lineText()).toMatch(/^Omega · Personal/);
  });

  it('when it can’t be read it says so, and tries again', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const get = vi.spyOn(s.store, 'get').mockRejectedValue(new ApiError('unavailable', 'no'));
    const p = await openPage(lang, s, a, '&saved=a.1');
    expect(
      await screen.findByText('Its name couldn’t be read.', undefined, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Save changes|^Save as/ })).toBeNull();
    get.mockRestore();
    await p.user.click(await inLine('Try again'));
    await says('Alpha · Personal');
    get.mockClear();
    typeIn(lang, other);
    await says('Alpha · Personal · changed since');
  });

  it('a name that can’t be read can be taken away', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    vi.spyOn(s.store, 'get').mockRejectedValue(new ApiError('unavailable', 'no'));
    const p = await openPage(lang, s, a, '&saved=a.1');
    await screen.findByText('Its name couldn’t be read.', undefined, { timeout: 5000 });
    await p.user.click(await inLine('Go on without the name'));
    await waitFor(() => {
      expect(p.saved()).toBeNull();
    });
    await waitFor(() => {
      expect(screen.queryByText('Its name couldn’t be read.')).toBeNull();
    });
  });
});
