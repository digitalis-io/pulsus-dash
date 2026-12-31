/** Shared steps of the PromQL page's tests: its four cards, and a stub whose lists count their reads. */
import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { expect, vi } from 'vitest';
import type { PromBrowseApi } from '../api/promBrowse';
import { stubPromBrowse } from '../api/stub/promBrowse';
import { StubApi } from '../api/StubApi';
import { openExplore, url } from './exploreTestKit';

export type Card = 'metric' | 'label' | 'value' | 'function';

export function card(kind: Card): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[data-tray="${kind}"]`);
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

export const row = (kind: Card, name: string | RegExp): Promise<HTMLElement> =>
  waitFor(() => within(card(kind)).getByRole('button', { name }));

export async function press(kind: Card, name: string | RegExp): Promise<void> {
  // The rows may be drawn anew between finding one and here; nobody can press one that is gone.
  let el = await row(kind, name);
  while (!el.isConnected) el = await row(kind, name);
  fireEvent.click(el);
}

export const search = (kind: Card, words: string): void => {
  const field = card(kind).querySelector('[data-tray-search]');
  if (field === null) throw new Error('no search field');
  fireEvent.change(field, { target: { value: words } });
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
  o: { tenant?: string; extra?: string; api?: StubApi } = {},
) {
  const r = openExplore(url(q, o.extra ?? '', o.tenant ?? 'demo'), {
    ...(o.api === undefined ? {} : { api: o.api }),
  });
  await waitFor(() => {
    expect(rows('metric').length).toBeGreaterThan(0);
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
