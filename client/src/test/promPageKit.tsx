/** Shared steps of the PromQL page's tests: its four cards, and a stub whose lists count their reads. */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, vi } from 'vitest';
import type { PromBrowseApi } from '../api/promBrowse';
import { stubPromBrowse } from '../api/stub/promBrowse';
import { StubApi } from '../api/StubApi';
import { openExplore, url } from './exploreTestKit';

export type Card = 'metric' | 'label' | 'value' | 'function';

const listOf = (kind: Card) => document.querySelector<HTMLElement>(`[data-tray="${kind}"]`);
/** The functions of the query, over the page. */
export function steps(): HTMLElement {
  const el = document.querySelector<HTMLElement>('[data-functions]');
  if (el === null) throw new Error('no row of functions');
  return el;
}

/** A list. That of all functions opens with its button, and nobody gets to the others before it is closed. */
export function card(kind: Card): HTMLElement {
  const isOpen = document.querySelector('[role="dialog"] [data-tray="function"]') !== null;
  if (kind === 'function' && listOf(kind) === null)
    fireEvent.click(steps().querySelector('[data-functions-open]') as Element);
  else if (kind !== 'function' && isOpen)
    fireEvent.keyDown(listOf('function') as HTMLElement, { key: 'Escape' });
  const el = listOf(kind);
  if (el === null) throw new Error(`no card of ${kind}`);
  return el;
}

/** The names of the rows of a card, as a screen reader says them. */
export const rows = (kind: Card): string[] =>
  [...card(kind).querySelectorAll('[data-main]')].map(
    (el) => (el.querySelector('[data-label]') ?? el).textContent,
  );

/** The names of its things, chosen ones first, as they stand. */
export const keys = (kind: Card): string[] =>
  [...card(kind).querySelectorAll<HTMLElement>('[data-key]')]
    .map((el) => el.dataset['key'] ?? '')
    .filter((k) => k !== '' && !k.includes(' '));

/** A row; of a metric that isn't the chosen one after the press that shows the others. A function may stand over the page. */
export function row(kind: Card, name: string | RegExp): Promise<HTMLElement> {
  return waitFor(() => {
    if (kind === 'function') {
      const own = within(steps()).queryByRole('button', { name });
      if (own !== null) return own;
      // One that is there, or is about to be, is taken out over the page.
      if (String(name).startsWith('Take ')) return within(steps()).getByRole('button', { name });
    }
    const list = within(card(kind));
    const found = list.queryByRole('button', { name });
    const all = document.querySelector('[data-all-metrics]');
    if (found === null && kind === 'metric' && all !== null) fireEvent.click(all);
    return found ?? list.getByRole('button', { name });
  });
}

export async function press(kind: Card, name: string | RegExp): Promise<void> {
  // The rows may be drawn anew between finding one and here; nobody can press one that is gone.
  let el = await row(kind, name);
  while (!el.isConnected) el = await row(kind, name);
  fireEvent.click(el);
}

/** The search field of a list, which its glass opens. */
export function field(kind: Card): HTMLElement {
  const own = () => card(kind).querySelector<HTMLElement>('[data-tree-filter] input');
  if (own() === null) fireEvent.click(card(kind).querySelector('[data-head-search]') as Element);
  const el = own();
  if (el === null) throw new Error('no search field');
  return el;
}

export const search = (kind: Card, words: string): void => {
  fireEvent.change(field(kind), { target: { value: words } });
};

type Lists = { [K in keyof PromBrowseApi]: ReturnType<typeof vi.fn<PromBrowseApi[K]>> };

/** An API whose lists are spied on; `own` answers instead of the stub. */
export function listApi(own: Partial<PromBrowseApi> = {}): { api: StubApi; lists: Lists } {
  const api = new StubApi();
  const lists = Object.fromEntries(
    Object.entries({ ...stubPromBrowse, ...own }).map(([k, f]) => [
      k,
      vi.fn(f as unknown as () => void),
    ]),
  ) as unknown as Lists;
  api.promBrowse = () => Promise.resolve(lists as unknown as PromBrowseApi);
  return { api, lists };
}

export async function openProm(
  q?: string,
  // `isNarrow`: the lists are in their sheet, and nobody has opened it.
  o: { tenant?: string; extra?: string; api?: StubApi; isNarrow?: boolean } = {},
) {
  const r = openExplore(url(q, o.extra ?? '', o.tenant ?? 'demo'), {
    ...(o.api === undefined ? {} : { api: o.api }),
  });
  await waitFor(() => {
    if (o.isNarrow === true) expect(steps()).toBeVisible();
    else expect(rows('metric').length).toBeGreaterThan(0);
  });
  const text = () => new URLSearchParams(r.router.state.location.search).get('q') ?? '';
  return { ...r, text };
}

export async function waitText(p: { text: () => string }, want: string): Promise<void> {
  await waitFor(() => {
    expect(p.text().replaceAll('$__rate_interval', 'w')).toBe(want);
  });
}

/** What the page says of the last press. */
export const said = (): string =>
  [...document.querySelectorAll('[data-prom-notice]')].map((e) => e.textContent).join(' ');

export const later = (ms: number): Promise<void> =>
  act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });

/** What a button says of itself when the keys get to it; nothing without a hint. */
export function hintOf(el: HTMLElement): string {
  fireEvent.keyDown(document.body, { key: 'Tab' });
  act(() => {
    el.blur();
    el.focus();
  });
  return document.querySelector('[role="tooltip"]')?.textContent ?? '';
}
export const alertButton = () => screen.getByRole('button', { name: 'Create alert' });
export const boardButton = () => screen.getByRole('button', { name: 'Add to a board' });
