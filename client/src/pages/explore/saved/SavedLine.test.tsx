// unit:saved-line (SRF-083, T09-022): which saved query is open, and that none is ever written over another, or over a
// colleague's newer one. On every query page.
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { installLogsLayout } from '../../../test/logsPageKit';
import {
  all,
  box,
  edit,
  etagOf,
  inLine,
  LANGS,
  LEE,
  line,
  openList,
  openOne,
  openPage,
  rowIn,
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
/** The page with A opened from the list, and B over it. */
async function both(lang: Lang) {
  const s = await savedApi({ seeds: seeds(lang) });
  const update = vi.spyOn(s.store, 'update');
  const p = await openPage(lang, s);
  await openOne(p.user, 'Alpha');
  await shows(p, TEXTS[lang].a);
  await openOne(p.user, 'Beta');
  await shows(p, TEXTS[lang].b);
  await says('Beta · Shared');
  return { s, p, update };
}
const STALE = /^Somebody changed it\. Save yours as a new one, or open it again/;
const press = async (p: { user: { click: (e: Element) => Promise<void> } }, name: string) => {
  await p.user.click(await inLine(name));
};

describe.each(LANGS)('unit:saved-line %s', (lang) => {
  const { a, b, other } = TEXTS[lang];

  it('says nothing while nothing is saved, and reads nothing', async () => {
    const s = await savedApi();
    const [get, list] = [vi.spyOn(s.store, 'get'), vi.spyOn(s.store, 'list')];
    const p = await openPage(lang, s, a);
    await edit(lang, p, other);
    expect(line()).toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('“changed since” comes with an edit, typed or run, and goes with Undo', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, a, `&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    typeIn(lang, other);
    await says('Alpha · Personal · changed since');
    await edit(lang, p, other);
    await says('Alpha · Personal · changed since');
    undo();
    await shows(p, a);
    await says('Alpha · Personal');
  });

  it('Undo from B to A: A’s line, and Save changes can’t write B; Redo: B again', async () => {
    const { s, p, update } = await both(lang);
    undo();
    await shows(p, a);
    await says('Alpha · Personal');
    expect(p.saved()).toMatch(/^a\./);
    undo(true);
    await shows(p, b);
    await says('Beta · Shared');
    undo();
    await shows(p, a);
    await edit(lang, p, other);
    await press(p, 'Save changes');
    await says('Alpha · Personal');
    expect(update.mock.calls.map(([uid]) => uid)).toEqual(['a']);
    expect(await all(s, lang)).toEqual([`Alpha (personal): ${other}`, `Beta (shared): ${b}`]);
  });

  it('Undo to a query that is of none: no line, and no way to write', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, other);
    await openOne(p.user, 'Beta');
    await says('Beta · Shared');
    undo();
    await shows(p, other);
    await says(null);
    expect(p.saved()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    undo(true);
    await shows(p, b);
    await says('Beta · Shared');
  });

  it('Back and Forward bring the name of their entry', async () => {
    const { p } = await both(lang);
    await act(() => p.router.navigate(-1));
    await shows(p, a);
    await says('Alpha · Personal');
    await act(() => p.router.navigate(1));
    await shows(p, b);
    await says('Beta · Shared');
  });

  it('what Undo doesn’t bring back is a change, that one sees', async () => {
    const s = await savedApi({
      seeds: [
        { uid: 'a', title: 'Alpha', spec: specOf(lang, a) },
        {
          uid: 'b',
          title: 'Beta',
          spec: specOf(
            lang,
            b,
            lang === 'promql'
              ? { chart: { vis: 'bars' } }
              : lang === 'logql'
                ? { lines: { order: 'oldest' } }
                : { traces: { by: 'name' } },
          ),
        },
      ],
    });
    const p = await openPage(lang, s);
    await openOne(p.user, 'Alpha');
    await openOne(p.user, 'Beta');
    await says('Beta · Personal');
    undo();
    await shows(p, a);
    await says('Alpha · Personal · changed since');
  });

  it('× takes the name away for good, and keeps the query', async () => {
    const { p } = await both(lang);
    await press(p, 'Go on without the name “Beta”');
    await says(null);
    expect([p.text(), p.saved()]).toEqual([b, null]);
    undo();
    await shows(p, a);
    await says('Alpha · Personal');
    undo(true);
    await shows(p, b);
    await says(null);
  });

  it('what is typed and not run is saved, and runs', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const p = await openPage(lang, s, a, `&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    typeIn(lang, other);
    await press(p, 'Save changes');
    await shows(p, other);
    await says('Alpha · Personal');
    expect(textOf(await s.store.get('a'))).toBe(other);
    expect(p.saved()).toBe(`a.${await etagOf(s, 'a')}`);
  });
});

describe.each(['promql', 'logql'] as const)('unit:saved-line %s: blank', (lang) => {
  const { a } = TEXTS[lang];
  it('nothing is no query: it isn’t saved', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const update = vi.spyOn(s.store, 'update');
    const p = await openPage(lang, s, a, `&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    typeIn(lang, ' ');
    await press(p, 'Save changes');
    expect(await screen.findByText('There is no query to save.')).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });
});

describe.each(LANGS)('unit:saved-line %s: which state is sent', (lang) => {
  const { a, b, other } = TEXTS[lang];
  /** Somebody else writes `b` over A. */
  const changedByLee = async (s: Awaited<ReturnType<typeof savedApi>>, uid: string) => {
    const etag = await etagOf(s, uid);
    await s.as(LEE, () => s.store.update(uid, etag, { spec: specOf(lang, 'theirs') }));
  };

  it.each(['a reload', 'a link'])(
    '%s after somebody’s change: refused, nothing written',
    async () => {
      const s = await savedApi({ seeds: seeds(lang) });
      const was = await etagOf(s, 'b');
      await changedByLee(s, 'b');
      const p = await openPage(lang, s, b, `&saved=b.${was}`);
      await says('Beta · Shared · changed since');
      await press(p, 'Save changes');
      expect(await screen.findByText(STALE)).toBeInTheDocument();
      expect(textOf(await s.store.get('b'))).toBe('theirs');
      // What is here can be kept as another one.
      expect(await inLine('Save as a new one…')).toBeEnabled();
      expect(p.text()).toBe(b);
    },
  );

  it('opened here, then somebody’s change: refused too', async () => {
    const { s, p } = await both(lang);
    await changedByLee(s, 'b');
    await edit(lang, p, other);
    await press(p, 'Save changes');
    expect(await screen.findByText(STALE)).toBeInTheDocument();
    expect(textOf(await s.store.get('b'))).toBe('theirs');
  });

  it('a rename in the list of what somebody changed doesn’t make theirs mine', async () => {
    const { s, p } = await both(lang);
    await changedByLee(s, 'b');
    const d = await openList(p.user);
    await rowIn(d, 'Beta');
    await p.user.click(await screen.findByRole('button', { name: 'More for “Beta”' }));
    await p.user.click(await screen.findByRole('menuitem', { name: 'Rename…' }));
    await p.user.keyboard('{Control>}a{/Control}Gamma{Enter}');
    await rowIn(d, 'Gamma');
    await p.user.keyboard('{Escape}');
    await says('Gamma · Shared · changed since');
    await press(p, 'Save changes');
    expect(await screen.findByText(STALE)).toBeInTheDocument();
    expect(textOf(await s.store.get('b'))).toBe('theirs');
  });

  it('a rename in the list of what is open goes on: the next save is written', async () => {
    const { s, p } = await both(lang);
    const d = await openList(p.user);
    await rowIn(d, 'Beta');
    await p.user.click(await screen.findByRole('button', { name: 'More for “Beta”' }));
    await p.user.click(await screen.findByRole('menuitem', { name: 'Rename…' }));
    await p.user.keyboard('{Control>}a{/Control}Gamma{Enter}');
    await rowIn(d, 'Gamma');
    await p.user.keyboard('{Escape}');
    await says('Gamma · Shared');
    expect(p.saved()).toBe(`b.${await etagOf(s, 'b')}`);
    await edit(lang, p, other);
    await press(p, 'Save changes');
    await says('Gamma · Shared');
    expect(textOf(await s.store.get('b'))).toBe(other);
  });

  it('a save of one’s own, Undo, Save changes: written', async () => {
    const { s, p } = await both(lang);
    await edit(lang, p, other);
    await press(p, 'Save changes');
    await says('Beta · Shared');
    undo();
    await shows(p, b);
    await says('Beta · Shared · changed since');
    await press(p, 'Save changes');
    await says('Beta · Shared');
    expect(textOf(await s.store.get('b'))).toBe(b);
  });

  it('opened again after somebody’s change, then Undo to what was there before: refused', async () => {
    const { s, p } = await both(lang);
    await changedByLee(s, 'b');
    await openOne(p.user, 'Beta');
    await shows(p, 'theirs');
    undo();
    await shows(p, b);
    await press(p, 'Save changes');
    expect(await screen.findByText(STALE)).toBeInTheDocument();
    expect(textOf(await s.store.get('b'))).toBe('theirs');
  });

  it('without a state in the address nothing is sent', async () => {
    const s = await savedApi({ seeds: seeds(lang) });
    const update = vi.spyOn(s.store, 'update');
    const p = await openPage(lang, s, other, '&saved=b');
    await says('Beta · Shared · changed since');
    await press(p, 'Save changes');
    expect(await screen.findByText(STALE)).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });

  it('an answer that was lost: pressed again it is done, not refused', async () => {
    const { s, p } = await both(lang);
    await edit(lang, p, other);
    const real = s.store.update.bind(s.store);
    vi.spyOn(s.store, 'update').mockImplementationOnce(async (...args) => {
      await real(...args);
      throw new ApiError('network', 'lost');
    });
    await press(p, 'Save changes');
    expect(await screen.findByText(/^No answer came/)).toBeInTheDocument();
    await press(p, 'Save changes');
    await waitFor(() => {
      expect(screen.queryByText(/^No answer came/)).toBeNull();
    });
    expect(screen.queryByText(STALE)).toBeNull();
    await waitFor(async () => {
      expect(p.saved()).toBe(`b.${await etagOf(s, 'b')}`);
    });
  });

  it('an answer that comes when another one is open changes nothing there', async () => {
    const { s, p } = await both(lang);
    await edit(lang, p, other);
    const real = s.store.update.bind(s.store);
    let go: () => void = () => undefined;
    vi.spyOn(s.store, 'update').mockImplementationOnce(async (...args) => {
      const r = await real(...args);
      await new Promise<void>((done) => (go = done));
      return r;
    });
    await press(p, 'Save changes');
    undo();
    undo();
    await shows(p, a);
    const saved = p.saved();
    await act(async () => {
      go();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect([p.text(), p.saved()]).toEqual([a, saved]);
    expect(box(lang)).toHaveValue(a);
    await says('Alpha · Personal');
  });
});

describe.each(LANGS)('unit:saved-line %s: who may', (lang) => {
  const { a, b, other } = TEXTS[lang];

  it('a Viewer changes their own, and saves a shared one as a new one', async () => {
    const s = await savedApi({ seeds: seeds(lang), permissions: VIEWER });
    const p = await openPage(lang, s, b, `&saved=b.${await etagOf(s, 'b')}`);
    await says('Beta · Shared');
    await edit(lang, p, other);
    await says('Beta · Shared · changed since');
    expect(await inLine('Save as a new one…')).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
    await openOne(p.user, 'Alpha');
    await shows(p, a);
    await edit(lang, p, other);
    await press(p, 'Save changes');
    await says('Alpha · Personal');
    expect(textOf(await s.store.get('a'))).toBe(other);
  });

  it.each([
    ['unknown', () => Promise.resolve([])],
    [
      'somebody else’s',
      () => Promise.resolve([{ uid: 'x', title: 'Theirs', by: LEE, spec: specOf(lang, 'x') }]),
    ],
    [
      'of the other language',
      () =>
        Promise.resolve([
          {
            uid: 'x',
            title: 'Other',
            spec: specOf(lang === 'promql' ? 'logql' : 'promql', 'x'),
          },
        ]),
    ],
  ])('one that is %s has no line, and the query runs', async (_what, seedsOf) => {
    const s = await savedApi({ seeds: await seedsOf() });
    const get = vi.spyOn(s.store, 'get');
    const p = await openPage(lang, s, a, '&saved=x.5');
    await waitFor(() => {
      expect(get).toHaveBeenCalled();
    });
    await says(null);
    expect(screen.queryByText('Theirs')).toBeNull();
    expect(p.text()).toBe(a);
    expect(box(lang)).toHaveValue(a);
  });
});

describe('unit:saved-line Clear', () => {
  it.each(['promql', 'traceql'] as const)(
    '%s: is a step without the name; Undo brings both back',
    async (lang) => {
      const { p } = await both(lang);
      await p.user.click(screen.getByRole('button', { name: 'Clear' }));
      await shows(p, '');
      await says(null);
      expect(p.saved()).toBeNull();
      undo();
      await shows(p, TEXTS[lang].b);
      await says('Beta · Shared');
    },
  );
});
