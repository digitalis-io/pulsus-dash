/** Shared steps of the tests of saved queries: each query page over the stub, somebody else who changes things, and the parts. */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, vi } from 'vitest';
import type { StubPerson } from '../api/stub/savedQueries';
import type { SavedQuery, SavedQueryArea, SavedQuerySpec } from '../api/savedQueries';
import type { StubApi } from '../api/StubApi';
import { ApiError } from '../api/types';
import { personalApi } from './boardTree';
import { openExplore, url } from './exploreTestKit';
import { resizeAll } from './fakeResizeObserver';
import { open as openFind, page as findUrl, q as asks } from './findPageKit';
import { flush, logsUrl, openLogs, resizeColumn } from './logsPageKit';

export const LANGS = ['promql', 'logql', 'traceql'] as const;
export type Lang = (typeof LANGS)[number];

/** Of each language: two queries that are saved, and what is typed over them. */
export const TEXTS = {
  promql: { a: 'up', b: 'max(up)', other: 'min(up)' },
  logql: { a: '{app="a"}', b: '{app="b"}', other: '{app="c"}' },
  // Of a form that has no words, so that the name that is offered is the text here too.
  traceql: {
    a: '{ name = "a" || kind = server }',
    b: '{ name = "b" || kind = server }',
    other: '{ name = "c" || kind = server }',
  },
} as const satisfies Record<Lang, object>;

export const LEE: StubPerson = { id: 'u-lee', author: { kind: 'user', name: 'Lee' } };
/** What an account of each role holds of what these pages ask for. */
export const VIEWER: readonly string[] = ['query.read', 'board.read'];

export const specOf = (
  lang: SavedQuerySpec['lang'],
  text: string,
  more: Partial<SavedQuerySpec> = {},
): SavedQuerySpec => ({ lang, queries: [{ ref: 'A', text }], ...more });

export interface Seed {
  readonly uid: string;
  readonly title: string;
  readonly spec: SavedQuerySpec;
  readonly area?: SavedQueryArea;
  /** Whose; absent: one's own. */
  readonly by?: StubPerson;
}

export async function savedApi(
  o: { seeds?: readonly Seed[]; permissions?: readonly string[]; signedIn?: boolean } = {},
) {
  const api = personalApi(o.signedIn === false ? {} : { private: true });
  const { permissions } = o;
  if (permissions !== undefined) {
    const read = api.getSession.bind(api);
    vi.spyOn(api, 'getSession').mockImplementation(async (...a) => ({
      ...(await read(...a)),
      permissions: [...permissions],
    }));
  }
  const store = await api.savedQueries();
  const self = store.person;
  /** Does it as `who`. */
  const as = async <T,>(who: StubPerson, f: () => Promise<T>): Promise<T> => {
    store.person = who;
    const p = f();
    // The stub answers in the next microtask.
    const r = await p;
    store.person = self;
    return r;
  };
  for (const { by = self, area = 'personal', ...q } of o.seeds ?? [])
    await as(by, () => store.create({ ...q, area }));
  return { api, store, as };
}
export type Saved = Awaited<ReturnType<typeof savedApi>>;

/** Waits until the page of `lang` can run a query. */
export async function ready(lang: Lang): Promise<void> {
  await screen.findByRole('textbox', { name: field(lang) });
  if (lang === 'logql') {
    await waitFor(() => {
      expect(document.querySelector('[data-explorer-results]')).not.toBeNull();
    });
    resizeColumn();
    await flush();
  } else
    act(() => {
      resizeAll(1000, 240);
    });
  const run = () => screen.queryByRole('button', { name: 'Run' });
  await waitFor(() => {
    expect(run() ?? document.querySelector('[data-run-ready]')).not.toBeNull();
  });
}

/** The page of `lang` with `q` and what else the address has. */
export async function openPage(lang: Lang, s: { readonly api: StubApi }, q?: string, extra = '') {
  const r =
    lang === 'promql'
      ? openExplore(url(q, extra), { api: s.api })
      : lang === 'logql'
        ? openLogs(logsUrl(q, extra), { api: s.api })
        : await openFind('', s.api, findUrl((q === undefined ? '' : asks(q)) + extra));
  await ready(lang);
  const params = () => new URLSearchParams(r.router.state.location.search);
  return {
    ...r,
    params,
    text: () => params().get('q') ?? '',
    saved: () => params().get('saved'),
  };
}
export type Page = Awaited<ReturnType<typeof openPage>>;

const FIELDS = {
  promql: 'PromQL query',
  logql: 'LogQL query',
  traceql: 'The query in TraceQL',
} as const;
const field = (lang: Lang): string => FIELDS[lang];
export const box = (lang: Lang) =>
  screen.getByRole<HTMLTextAreaElement>('textbox', { name: field(lang) });

/** Types into the query, and runs nothing. */
export const typeIn = (lang: Lang, text: string): void => {
  fireEvent.input(box(lang), { target: { value: text } });
};
/** Types and runs. */
export async function edit(lang: Lang, p: Page, text: string): Promise<void> {
  // The chart is there since the query is, and nothing runs before it has a width.
  if (lang === 'promql')
    act(() => {
      resizeAll(1000, 240);
    });
  typeIn(lang, text);
  fireEvent.keyDown(box(lang), { key: 'Enter', shiftKey: true });
  await shows(p, text);
}
export const shows = (p: Page, text: string): Promise<void> =>
  waitFor(() => {
    expect(p.text()).toBe(text);
  });
/** Ctrl+Z, and with `redo` Ctrl+Shift+Z, where no field has the focus. */
export const undo = (redo = false): void => {
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, shiftKey: redo });
};

export const line = (): HTMLElement | null => document.querySelector('[data-saved-line]');
/** What the line says; null without one. */
export const lineText = (): string | null =>
  line()?.querySelector('[data-saved-name]')?.textContent ?? null;
export const says = (text: string | null): Promise<void> =>
  waitFor(() => {
    expect(lineText()).toBe(text);
  });
export async function inLine(name: string | RegExp): Promise<HTMLElement> {
  await waitFor(() => {
    expect(line()).not.toBeNull();
  });
  return within(line() as HTMLElement).findByRole('button', { name });
}

type User = Page['user'];
/** The dialog of `el`: until it has loaded another one stands in its place. */
function around(el: HTMLElement): HTMLElement {
  const d = el.closest<HTMLElement>('[role="dialog"]');
  if (d === null) throw new Error('not in a dialog');
  return d;
}
export async function openList(user: User): Promise<HTMLElement> {
  await user.click(await screen.findByRole('button', { name: 'Saved queries' }));
  return around(await screen.findByRole('searchbox', { name: 'Find by name or query' }));
}
/** The rows as they are read: their names. */
export const rowsIn = (d: HTMLElement): string[] =>
  [...d.querySelectorAll('[data-saved-row] [data-name]')].map((x) => x.textContent);
export const rowIn = (d: HTMLElement, title: string): Promise<HTMLElement> =>
  within(d).findByRole('button', { name: new RegExp(`^${title}\\b`) });
/** Opens one from the list. */
export async function openOne(user: User, title: string): Promise<void> {
  const d = await openList(user);
  await user.click(await rowIn(d, title));
  await noDialog();
}
export const noDialog = (): Promise<void> =>
  waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });
export async function openSave(user: User): Promise<HTMLElement> {
  await user.click(await screen.findByRole('button', { name: 'Save query…' }));
  return around(await screen.findByRole('textbox', { name: 'Name' }));
}
export const nameIn = (d: HTMLElement) =>
  within(d).getByRole<HTMLInputElement>('textbox', { name: 'Name' });
export const choose = (user: User, d: HTMLElement, name: string | RegExp): Promise<void> =>
  user.click(within(d).getByRole('radio', { name }));
export const save = (user: User, d: HTMLElement): Promise<void> =>
  user.click(within(d).getByRole('button', { name: 'Save' }));

/** All that a person can see, as `title (area): text`. */
export async function all(s: Saved, lang: Lang): Promise<string[]> {
  const { items } = await s.store.list(lang);
  return items.map((q) => `${q.title} (${q.area}): ${q.text}`).sort();
}
export const etagOf = async (s: Saved, uid: string): Promise<string> =>
  (await s.store.get(uid)).etag;
export const textOf = (q: SavedQuery): string | undefined => q.spec.queries[0]?.text;

type Call = 'create' | 'update' | 'get' | 'remove';
/** The next call of `what` is done, and its answer waits for `go`. */
export function hold(s: Saved, what: Call): { readonly go: () => Promise<void> } {
  let go = (): void => undefined;
  const wait = new Promise<void>((done) => (go = done));
  const real = s.store[what].bind(s.store) as (...a: unknown[]) => Promise<never>;
  vi.spyOn(s.store, what).mockImplementationOnce(async (...a: unknown[]) => {
    const answer = real(...a);
    await answer.catch(() => undefined);
    await wait;
    return answer;
  });
  return {
    go: () =>
      act(async () => {
        go();
        await new Promise((r) => setTimeout(r, 20));
      }),
  };
}
/** The next call of `what` that isn't refused is done, and its answer lost. */
export function lose(s: Saved, what: Call): void {
  const real = s.store[what].bind(s.store) as (...a: unknown[]) => Promise<never>;
  const spy = vi.spyOn(s.store, what).mockImplementation(async (...a: unknown[]) => {
    await real(...a);
    spy.mockRestore();
    throw new ApiError('network', 'lost');
  });
}
export const go = (p: Page, to: number | string): Promise<void> =>
  act(async () => {
    await (typeof to === 'number' ? p.router.navigate(to) : p.router.navigate(to));
  });
