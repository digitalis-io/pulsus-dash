/** Seeds, lookups and steps of the board tree's unit tests (#877). */
import { act, screen, waitFor, within } from '@testing-library/react';
import { expect, vi } from 'vitest';
import { STUB_FOLDERS_KEY, StubApi } from '../api/StubApi';
import { writeTreeMemory } from '../shell/boardsNavState';
import { renderApp } from './renderApp';
import { seedWith } from './seeds';

const f = (uid: string, title: string, parent = 'root') => ({ uid, title, parent });
const spec = (title: string) => ({ title, panels: [], sections: [] });
export const board = (uid: string, title: string) => ({
  uid,
  title,
  updatedAt: '2026-11-18T09:30:00.000Z',
  spec: spec(title),
});

/** Infra (Kafka (Lag, Topics), Empty), Shop (Carts); Overview, Payments. */
export function api(): StubApi {
  localStorage.setItem(
    STUB_FOLDERS_KEY,
    JSON.stringify({
      folders: [
        f('infra', 'Infra'),
        f('kafka', 'Kafka', 'infra'),
        f('empty', 'Empty one', 'infra'),
        f('shop', 'Shop'),
      ],
      boards: { lag: 'kafka', topics: 'kafka', carts: 'shop' },
    }),
  );
  return new StubApi(
    seedWith({
      boards: [
        board('lag', 'Lag'),
        board('topics', 'Topics'),
        board('carts', 'Carts'),
        board('over', 'Overview'),
        board('pay', 'Payments'),
      ],
    }),
  );
}

/** The same with Personal (Drafts, Mine). */
export function personalApi(o: { private?: true } = {}): StubApi {
  localStorage.setItem(
    STUB_FOLDERS_KEY,
    JSON.stringify({
      folders: [
        f('infra', 'Infra'),
        f('kafka', 'Kafka', 'infra'),
        f('empty', 'Empty one', 'infra'),
        f('shop', 'Shop'),
        f('drafts', 'Drafts', 'personal'),
      ],
      boards: { lag: 'kafka', topics: 'kafka', carts: 'shop', mine: 'personal' },
      ...o,
    }),
  );
  return new StubApi(
    seedWith({
      boards: [
        board('lag', 'Lag'),
        board('topics', 'Topics'),
        board('carts', 'Carts'),
        board('over', 'Overview'),
        board('pay', 'Payments'),
        board('mine', 'Mine'),
      ],
    }),
  );
}

export const theTree = () => screen.findByRole('tree', { name: 'Boards' });
export const row = (name: string) => screen.getByRole('treeitem', { name });
export const names = () =>
  screen
    .getAllByRole('treeitem')
    .map((x) => document.getElementById(x.getAttribute('aria-labelledby') ?? '')?.textContent);
export const focused = () => {
  const at = document.activeElement?.getAttribute('aria-labelledby') ?? '';
  return document.getElementById(at)?.textContent;
};
export const current = () =>
  [...document.querySelectorAll('aside [aria-current="page"]')].map((x) =>
    x.getAttribute('role') === 'treeitem' ? focusName(x) : x.textContent,
  );
const focusName = (x: Element) =>
  `row ${document.getElementById(x.getAttribute('aria-labelledby') ?? '')?.textContent ?? ''}`;
export const soft = () => [...document.querySelectorAll('[data-soft]')].map(focusName);

export async function show(url: string, folders: string[] = [], a = api()) {
  writeTreeMemory(localStorage, { folders });
  const app = renderApp(url, { api: a });
  await theTree();
  return { ...app, api: a };
}

/** Opens the menu of `name` and presses `item`. */
export async function pick(user: ReturnType<typeof renderApp>['user'], name: string, item: string) {
  const [more] = within(row(name)).getAllByRole('button', { name: `Actions for ${name}` });
  if (more === undefined) throw new Error(`no menu for ${name}`);
  await user.click(more);
  await user.click(await screen.findByRole('menuitem', { name: item }));
  return dialog();
}

/** The open dialog, once its chunk is in. */
export async function dialog(name?: string | RegExp): Promise<HTMLElement> {
  return waitFor(() => {
    const d = screen.getByRole('dialog', name === undefined ? {} : { name });
    expect(d.querySelector('[data-lazy-dialog]')).toBeNull();
    return d;
  });
}

export async function noDialog(): Promise<void> {
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull();
  });
}

/** From now on each read of the tree answers `ms` after the server had it. */
export function slowTree(a: StubApi, ms = 150): void {
  const read = a.getBoardTree.bind(a);
  vi.spyOn(a, 'getBoardTree').mockImplementation(async (...args) => {
    const tree = await read(...args);
    await new Promise((r) => setTimeout(r, ms));
    return tree;
  });
}

/** Lets a slow read arrive and what it starts end. */
export const settle = (ms = 300): Promise<void> =>
  act(() => new Promise<void>((r) => setTimeout(r, ms)));
