// unit:saved-dialogs (SRF-083, IA-029): saving, finding, renaming and deleting, on both pages.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SavedQueryNew } from '../../../api/savedQueries';
import { ApiError } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { installLogsLayout } from '../../../test/logsPageKit';
import {
  all,
  choose,
  edit,
  etagOf,
  inLine,
  LANGS,
  LEE,
  line,
  lose,
  nameIn,
  noDialog,
  openList,
  openPage,
  openSave,
  rowIn,
  rowsIn,
  save,
  savedApi,
  says,
  shows,
  specOf,
  textOf,
  TEXTS,
  typeIn,
  undo,
  VIEWER,
  type Lang,
  type Saved,
  type Seed,
} from '../../../test/savedKit';

vi.mock('../../../editor/editor', () => import('../../../test/fakeEditor'));
vi.mock('../../../editor/logqlEditor', () => import('../../../test/fakeLogqlEditor'));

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
  { uid: 'b', title: 'Beta', area: 'shared', by: LEE, spec: specOf(lang, TEXTS[lang].b) },
];
const EVERYTHING = '{service_name=~".+", service_name!="edge"}';
const radios = (d: HTMLElement) =>
  within(d)
    .getAllByRole('radio')
    .map((r) => r.closest('label')?.textContent);
/** The first create is done, and its answer lost. */
function loseFirst(s: Saved): void {
  const real = s.store.create.bind(s.store);
  vi.spyOn(s.store, 'create').mockImplementationOnce(async (q: SavedQueryNew) => {
    await real(q);
    throw new ApiError('network', 'lost');
  });
}
const more = async (p: Awaited<ReturnType<typeof openPage>>, title: string, item: string) => {
  await p.user.click(await screen.findByRole('button', { name: `More for “${title}”` }));
  await p.user.click(await screen.findByRole('menuitem', { name: item }));
};

describe.each(LANGS)('unit:saved-dialogs %s: saving', (lang) => {
  const { a, b, other } = TEXTS[lang];

  it('offers a name, saves for oneself alone, and the page is of it', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    const d = await openSave(p.user, lang);
    const name = nameIn(d);
    expect(name).toHaveValue(a);
    expect(name).toHaveFocus();
    expect([name.selectionStart, name.selectionEnd]).toEqual([0, a.length]);
    expect(radios(d)).toEqual(['Only you', 'Everybody']);
    expect(within(d).getByRole('radio', { name: 'Only you' })).toBeChecked();
    await p.user.keyboard('Mine{Enter}');
    await noDialog();
    await says('Mine · Personal');
    expect(await all(s, lang)).toEqual([`Mine (personal): ${a}`]);
    const [q] = (await s.store.list(lang)).items;
    expect(p.saved()).toBe(`${q?.uid ?? ''}.${q?.etag ?? ''}`);
    // No step of its own.
    expect(p.text()).toBe(a);
  });

  it('saves what is typed and not run, and runs it', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    typeIn(lang, other);
    const d = await openSave(p.user, lang);
    const name = lang === 'promql' ? 'up' : other;
    expect(nameIn(d)).toHaveValue(name);
    await choose(p.user, d, 'Everybody');
    await save(p.user, d);
    await shows(p, other);
    await says(`${name} · Shared`);
    expect(await all(s, lang)).toEqual([`${name} (shared): ${other}`]);
    undo();
    await shows(p, a);
    await says(null);
  });

  it('saves what is only typed, on a page where nothing has run', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s);
    const button = () =>
      screen.getByRole('button', { name: lang === 'promql' ? 'Save' : 'Save query…' });
    // The log page has the query of everything by now, which can be saved.
    if (lang === 'logql') await shows(p, EVERYTHING);
    else expect(button()).toBeDisabled();
    typeIn(lang, a);
    expect(button()).toBeEnabled();
    if (lang === 'promql') {
      await p.user.click(button());
      const items = await screen.findAllByRole('menuitem');
      // The others are about a query that ran.
      expect(items.map((x) => x.getAttribute('aria-disabled') === 'true')).toEqual([
        false,
        true,
        true,
        true,
      ]);
      await p.user.keyboard('{Escape}');
    }
    const d = await openSave(p.user, lang);
    await save(p.user, d);
    await shows(p, a);
    await says(`${a} · Personal`);
    expect(await all(s, lang)).toEqual([`${a} (personal): ${a}`]);
  });

  it('changes the open one, or makes another of it', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, b, `&saved=b.${await etagOf(s, 'b')}`);
    await says('Beta · Shared');
    await edit(lang, p, other);
    let d = await openSave(p.user, lang);
    expect(within(d).getByRole('radio', { name: 'Change “Beta”' })).toBeChecked();
    expect(nameIn(d)).toHaveValue('Beta');
    expect(within(d).getByRole('radio', { name: 'Everybody' })).toBeChecked();
    await save(p.user, d);
    await noDialog();
    await says('Beta · Shared');
    expect(await all(s, lang)).toEqual([`Alpha (personal): ${a}`, `Beta (shared): ${other}`]);
    d = await openSave(p.user, lang);
    await choose(p.user, d, 'Save as a new one');
    await p.user.clear(nameIn(d));
    await p.user.type(nameIn(d), 'Gamma');
    await save(p.user, d);
    await says('Gamma · Shared');
    expect(await all(s, lang)).toEqual([
      `Alpha (personal): ${a}`,
      `Beta (shared): ${other}`,
      `Gamma (shared): ${other}`,
    ]);
  });

  it('says who sees it from now on, before it is done', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, a, `&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    let d = await openSave(p.user, lang);
    expect(within(d).queryByText('Everybody will see it.')).toBeNull();
    await choose(p.user, d, 'Everybody');
    expect(within(d).getByText('Everybody will see it.')).toBeInTheDocument();
    await save(p.user, d);
    await says('Alpha · Shared');
    d = await openSave(p.user, lang);
    await choose(p.user, d, 'Only you');
    expect(within(d).getByText('Others lose it.')).toBeInTheDocument();
    await save(p.user, d);
    await says('Alpha · Personal');
    expect((await s.store.get('a')).area).toBe('personal');
  });

  it('is refused when somebody changed it, and can be saved as a new one there', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const was = await etagOf(s, 'b');
    await s.as(LEE, () => s.store.update('b', was, { spec: specOf(lang, 'theirs') }));
    const p = await openPage(lang, s, b, `&saved=b.${was}`);
    await says('Beta · Shared · changed since');
    const d = await openSave(p.user, lang);
    await save(p.user, d);
    expect(await within(d).findByRole('alert')).toHaveTextContent('Somebody changed it.');
    expect(textOf(await s.store.get('b'))).toBe('theirs');
    await choose(p.user, d, 'Save as a new one');
    await save(p.user, d);
    await noDialog();
    expect(await all(s, lang)).toHaveLength(3);
    expect(textOf(await s.store.get('b'))).toBe('theirs');
  });

  it('after a lost answer there is one, as it was asked for last', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    loseFirst(s);
    const d = await openSave(p.user, lang);
    await choose(p.user, d, 'Everybody');
    await save(p.user, d);
    expect(await within(d).findByRole('alert')).toHaveTextContent('No answer came');
    await choose(p.user, d, 'Only you');
    await p.user.clear(nameIn(d));
    await p.user.type(nameIn(d), 'Mine');
    await save(p.user, d);
    await says('Mine · Personal');
    expect(await all(s, lang)).toEqual([`Mine (personal): ${a}`]);
  });

  it('after a lost answer, one that somebody has changed since stays as they left it', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    loseFirst(s);
    const d = await openSave(p.user, lang);
    await choose(p.user, d, 'Everybody');
    await save(p.user, d);
    await within(d).findByRole('alert');
    const [made] = (await s.store.list(lang)).items;
    await s.as(LEE, () =>
      s.store.update(made?.uid ?? '', made?.etag ?? '', { spec: specOf(lang, 'theirs') }),
    );
    await save(p.user, d);
    await noDialog();
    expect(new Set(await all(s, lang))).toEqual(
      new Set([`${a} (shared): ${a}`, `${a} (shared): theirs`]),
    );
  });

  it('a change whose answer was lost, changed again: it goes on from that', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, a, `&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    await edit(lang, p, other);
    lose(s, 'update');
    await p.user.click(await inLine('Save changes'));
    expect(await screen.findByText(/^No answer came/)).toBeInTheDocument();
    // The next one from the dialog, with another name, and that answer is lost too.
    lose(s, 'update');
    const d = await openSave(p.user, lang);
    await p.user.clear(nameIn(d));
    await p.user.type(nameIn(d), 'One');
    await save(p.user, d);
    expect(await within(d).findByRole('alert')).toHaveTextContent('No answer came');
    await p.user.clear(nameIn(d));
    await p.user.type(nameIn(d), 'Two');
    await save(p.user, d);
    await noDialog();
    await says('Two · Personal');
    expect(await all(s, lang)).toContain(`Two (personal): ${other}`);
    expect(p.saved()).toBe(`a.${await etagOf(s, 'a')}`);
  });

  it('puts a refusal at its field, and keeps what was typed', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    const d = await openSave(p.user, lang);
    await p.user.clear(nameIn(d));
    await save(p.user, d);
    expect(await within(d).findByText('Give it a name.')).toBeInTheDocument();
    expect(nameIn(d)).toBeInvalid();
    const long = 'x'.repeat(201);
    await p.user.click(nameIn(d));
    await p.user.paste(long);
    expect(nameIn(d)).toBeValid();
    await save(p.user, d);
    expect(
      await within(d).findByText('The name is too long: at most 200 characters.'),
    ).toBeInTheDocument();
    expect(nameIn(d)).toHaveValue(long);
    expect(await all(s, lang)).toEqual([]);
  });

  it('a Viewer saves for themselves only, a shared one as a new one', async () => {
    const s = await savedApi({ seeds: seeds(lang), permissions: VIEWER });
    const p = await openPage(lang, s, b, `&saved=b.${await etagOf(s, 'b')}`);
    await says('Beta · Shared');
    const d = await openSave(p.user, lang);
    expect(within(d).queryAllByRole('radio', { name: /Everybody|Change/ })).toEqual([]);
    expect(within(d).getByText('Only you')).toBeInTheDocument();
    await save(p.user, d);
    await says('Beta · Personal');
    expect(await all(s, lang)).toEqual([
      `Alpha (personal): ${a}`,
      `Beta (personal): ${b}`,
      `Beta (shared): ${b}`,
    ]);
  });

  it('until people sign in, says that Personal isn’t private', async () => {
    const s = await savedApi({ signedIn: false });
    const p = await openPage(lang, s, a);
    const d = await openSave(p.user, lang);
    const notice = 'Not private yet. Until sign-in is set up, everyone who can open this site';
    await waitFor(() => {
      expect(radios(d)).toEqual(['Personal', 'Everybody']);
    });
    expect(within(d).getByText(new RegExp(`^${notice}`))).toBeInTheDocument();
    await choose(p.user, d, 'Everybody');
    expect(within(d).queryByText(new RegExp(`^${notice}`))).toBeNull();
    await choose(p.user, d, 'Personal');
    await save(p.user, d);
    await noDialog();
    const l = await openList(p.user);
    expect(await within(l).findByText(new RegExp(`^${notice}`))).toBeInTheDocument();
  });

  it('gives the focus back to the button', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s, a);
    const d = await openSave(p.user, lang);
    await p.user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await noDialog();
    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: lang === 'promql' ? 'Save' : 'Save query…' }),
      ).toHaveFocus();
    });
    expect(await all(s, lang)).toEqual([]);
  });
});

describe.each(LANGS)('unit:saved-dialogs %s: finding', (lang) => {
  const { a, b, other } = TEXTS[lang];

  it('has one’s own and the shared ones of this language, and finds words in any order', async () => {
    const s = await savedApi({
      seeds: [
        ...seeds(lang),
        { uid: 'c', title: 'Errors of the shop', area: 'shared', spec: specOf(lang, other) },
        { uid: 'x', title: 'Theirs', by: LEE, spec: specOf(lang, a) },
        {
          uid: 'y',
          title: 'Other language',
          spec: specOf(lang === 'promql' ? 'logql' : 'promql', 'x'),
        },
      ],
    });
    const p = await openPage(lang, s);
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    expect(rowsIn(d)).toEqual(['Alpha', 'Errors of the shop', 'Beta']);
    expect(within(d).getByRole('region', { name: 'Personal' })).toHaveTextContent('Alpha');
    expect(within(d).getByRole('region', { name: 'Shared' })).toHaveTextContent('Lee');
    expect(within(d).getByRole('searchbox', { name: 'Find by name or query' })).toHaveFocus();
    await p.user.keyboard('SHOP err');
    expect(rowsIn(d)).toEqual(['Errors of the shop']);
    await p.user.clear(within(d).getByRole('searchbox'));
    await p.user.click(within(d).getByRole('searchbox'));
    await p.user.paste(b);
    expect(rowsIn(d)).toEqual(['Beta']);
    await p.user.keyboard('zzz');
    expect(rowsIn(d)).toEqual([]);
    await p.user.click(within(d).getByRole('button', { name: 'Clear the search' }));
    expect(rowsIn(d)).toHaveLength(3);
  });

  it('opens by keys: down from the search, on, and Enter', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, other);
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    await p.user.keyboard('{ArrowDown}');
    expect(await rowIn(d, 'Alpha')).toHaveFocus();
    await p.user.keyboard('{ArrowDown}');
    expect(await rowIn(d, 'Beta')).toHaveFocus();
    await p.user.keyboard('{ArrowUp}{ArrowUp}');
    expect(within(d).getByRole('searchbox')).toHaveFocus();
    await p.user.keyboard('{ArrowDown}{ArrowDown}{Enter}');
    await shows(p, b);
    await noDialog();
    await says('Beta · Shared');
    expect(p.saved()).toBe(`b.${await etagOf(s, 'b')}`);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Saved queries' })).toHaveFocus();
    });
  });

  it('what was typed and not run comes back with Undo', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, a);
    typeIn(lang, other);
    const d = await openList(p.user);
    await p.user.click(await rowIn(d, 'Beta'));
    await shows(p, b);
    undo();
    await shows(p, other);
    await says(null);
  });

  it('renames in the row: Enter saves, Escape leaves', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s);
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    await more(p, 'Alpha', 'Rename…');
    const field = await within(d).findByRole('textbox', { name: 'Name' });
    await waitFor(() => {
      expect(field).toHaveFocus();
    });
    await p.user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBe(d);
    await rowIn(d, 'Alpha');
    await more(p, 'Alpha', 'Rename…');
    await waitFor(() => {
      expect(within(d).getByRole('textbox', { name: 'Name' })).toHaveFocus();
    });
    await p.user.keyboard('Omega{Enter}');
    await rowIn(d, 'Omega');
    expect(await all(s, lang)).toContain(`Omega (personal): ${a}`);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'More for “Omega”' })).toHaveFocus();
    });
  });

  it('a press on the search ends a rename, and leaves the focus there', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s);
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    await more(p, 'Alpha', 'Rename…');
    await waitFor(() => {
      expect(within(d).getByRole('textbox', { name: 'Name' })).toHaveFocus();
    });
    await p.user.click(within(d).getByRole('searchbox'));
    await new Promise((r) => setTimeout(r, 30));
    expect(within(d).queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(within(d).getByRole('searchbox')).toHaveFocus();
    await p.user.keyboard('bet');
    expect(rowsIn(d)).toEqual(['Beta']);
  });

  it('a rename whose answer was lost, typed again: it has the last name', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s);
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    lose(s, 'update');
    await more(p, 'Alpha', 'Rename…');
    await p.user.keyboard('{Control>}a{/Control}One{Enter}');
    expect(await within(d).findByText(/^No answer came/)).toBeInTheDocument();
    await p.user.clear(within(d).getByRole('textbox', { name: 'Name' }));
    await p.user.type(within(d).getByRole('textbox', { name: 'Name' }), 'Two{Enter}');
    await rowIn(d, 'Two');
    expect((await s.store.get('a')).title).toBe('Two');
  });

  it.each(['nobody else', 'somebody'] as const)(
    'after that, and %s has changed it: what is refused says so',
    async (who) => {
      const s = await savedApi({ seeds: seeds(lang) });
      const p = await openPage(lang, s, b, `&saved=b.${await etagOf(s, 'b')}`);
      await says('Beta · Shared');
      await edit(lang, p, other);
      const d = await openList(p.user);
      await rowIn(d, 'Beta');
      for (const name of ['One', 'Two']) {
        if (name === 'One') {
          lose(s, 'update');
          await more(p, 'Beta', 'Rename…');
        }
        const field = await within(d).findByRole('textbox', { name: 'Name' });
        await p.user.clear(field);
        await p.user.type(field, `${name}{Enter}`);
        if (name === 'One') await within(d).findByText(/^No answer came/);
      }
      await rowIn(d, 'Two');
      // Once more: that is one's own, of a state that nobody can tell of.
      await more(p, 'Two', 'Rename…');
      await p.user.keyboard('{Control>}a{/Control}Three{Enter}');
      await rowIn(d, 'Three');
      const etag = await etagOf(s, 'b');
      if (who === 'somebody') await s.as(LEE, () => s.store.update('b', etag, { title: 'Theirs' }));
      await p.user.keyboard('{Escape}');
      await noDialog();
      const says2 = who === 'somebody' ? /^Somebody changed it\./ : /^The saved one is newer/;
      const d2 = await openSave(p.user, lang);
      await save(p.user, d2);
      expect(await within(d2).findByRole('alert')).toHaveTextContent(says2);
      await p.user.keyboard('{Escape}');
      await noDialog();
      await p.user.click(await inLine('Save changes'));
      await waitFor(() => {
        expect(line()).toHaveTextContent(new RegExp(says2.source.slice(1)));
      });
      expect(textOf(await s.store.get('b'))).toBe(b);
    },
  );

  it('asks before it deletes, and says who loses it', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, a, `&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    await more(p, 'Beta', 'Delete…');
    expect(
      await within(d).findByText('It can’t be brought back. Everybody loses it.'),
    ).toBeInTheDocument();
    await p.user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await rowIn(d, 'Beta');
    await more(p, 'Alpha', 'Delete…');
    expect(await within(d).findByText('It can’t be brought back.')).toBeInTheDocument();
    await p.user.click(within(d).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(rowsIn(d)).toEqual(['Beta']);
    });
    expect(await all(s, lang)).toEqual([`Beta (shared): ${b}`]);
    // The page keeps the query, of no name now.
    await p.user.keyboard('{Escape}');
    await says(null);
    expect([p.text(), p.saved()]).toEqual([a, null]);
  });

  it('a change of somebody else is shown first, and nothing is done', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s);
    const d = await openList(p.user);
    await rowIn(d, 'Beta');
    await s.as(LEE, async () => {
      const etag = (await s.store.get('b')).etag;
      return s.store.update('b', etag, { title: 'Theirs now' });
    });
    await more(p, 'Beta', 'Delete…');
    await p.user.click(await within(d).findByRole('button', { name: 'Delete' }));
    expect(
      await within(d).findByText('Somebody changed it. Look, then do it again.'),
    ).toBeInTheDocument();
    await rowIn(d, 'Theirs now');
    expect(await all(s, lang)).toContain(`Theirs now (shared): ${b}`);
  });

  it('a delete whose answer was lost is done when it is pressed again', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s);
    const real = s.store.remove.bind(s.store);
    vi.spyOn(s.store, 'remove').mockImplementationOnce(async (...args) => {
      await real(...args);
      throw new ApiError('network', 'lost');
    });
    const d = await openList(p.user);
    await rowIn(d, 'Alpha');
    await more(p, 'Alpha', 'Delete…');
    await p.user.click(await within(d).findByRole('button', { name: 'Delete' }));
    expect(await within(d).findByText(/^No answer came/)).toBeInTheDocument();
    await p.user.click(within(d).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(rowsIn(d)).toEqual(['Beta']);
    });
  });

  it('a Viewer has ⋯ on their own alone', async () => {
    const s = await savedApi({ seeds: seeds(lang), permissions: VIEWER });
    const p = await openPage(lang, s);
    const d = await openList(p.user);
    await rowIn(d, 'Beta');
    expect(
      within(d)
        .getAllByRole('button', { name: /^More for/ })
        .map((x) => x.getAttribute('aria-label')),
    ).toEqual(['More for “Alpha”']);
  });

  it('says how to save the first one, and tries again when it can’t be read', async () => {
    const s = await savedApi();
    const p = await openPage(lang, s);
    const list = vi.spyOn(s.store, 'list');
    list.mockRejectedValueOnce(new ApiError('unavailable', 'no'));
    const d = await openList(p.user);
    expect(await within(d).findByText('The saved queries couldn’t be read.')).toBeInTheDocument();
    await p.user.click(within(d).getByRole('button', { name: 'Try again' }));
    expect(await within(d).findByText(/^Nothing is saved yet\./)).toBeInTheDocument();
  });
});

describe('unit:saved-dialogs PromQL alone', () => {
  it('says what goes along, and offers the title that a panel would have', async () => {
    const s = await savedApi();
    const p = await openPage(
      'promql',
      s,
      'sum by (job) (up)',
      '&q=up&hide=B&vis=bars&cmp=1d&line=9',
    );
    const d = await openSave(p.user, 'promql');
    expect(nameIn(d)).toHaveValue('up by job');
    expect(within(d).getByText('2 queries, one of them hidden · Bars')).toBeInTheDocument();
    await save(p.user, d);
    await says('up by job · Personal');
    const [q] = (await s.store.list('promql')).items;
    expect((await s.store.get(q?.uid ?? '')).spec).toEqual({
      lang: 'promql',
      queries: [
        { ref: 'A', text: 'sum by (job) (up)' },
        { ref: 'B', text: 'up', hidden: true },
      ],
      chart: { vis: 'bars', compare: '1d', limit: 9 },
    });
    expect(await inLine('Go on without the name “up by job”')).toBeEnabled();
  });
});

describe('unit:saved-dialogs on the log page before it has a query', () => {
  const a = TEXTS.logql.a;
  it.each(['while the dialog is open', 'before it'])(
    'saves what is typed as typed, when the query of everything comes %s',
    async (when) => {
      const s = await savedApi();
      const real = await s.api.logFields();
      let answer: () => void = () => undefined;
      const held = new Promise<void>((r) => {
        answer = r;
      });
      s.api.logFields = () =>
        Promise.resolve({ ...real, begin: (...x) => held.then(() => real.begin(...x)) });
      const p = await openPage('logql', s);
      expect(screen.getByRole('button', { name: 'Save query…' })).toBeDisabled();
      typeIn('logql', a);
      const filled = async () => {
        answer();
        await shows(p, EVERYTHING);
      };
      if (when === 'before it') await filled();
      const d = await openSave(p.user, 'logql');
      if (when !== 'before it') await filled();
      await save(p.user, d);
      await shows(p, a);
      await says(`${a} · Personal`);
      expect(await all(s, 'logql')).toEqual([`${a} (personal): ${a}`]);
    },
  );
});
