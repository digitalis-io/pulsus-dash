/** What the tests of the page that finds traces share: the page on the stub, with some of its answers replaced or held. */
import { act, screen, within } from '@testing-library/react';
import { vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import type { TracesApi } from '../api/traces';
import { resizeAll } from './fakeResizeObserver';
import { renderApp } from './renderApp';

const HOUR = 'from=2026-11-18T13:35:00.000Z&to=2026-11-18T14:35:00.000Z';
/** The address of the page, on a day with slow requests. */
export const page = (more = '', time = HOUR): string =>
  `/t/demo/query/traceql?${time}&refresh=off${more}`;
export const q = (text: string): string => `&q=${encodeURIComponent(text)}`;

/** The stub, with some of its answers replaced. */
export function apiWith(also: (own: TracesApi) => Partial<TracesApi>): StubApi {
  const api = new StubApi();
  const all = api.traces.bind(api);
  vi.spyOn(api, 'traces').mockImplementation(async () => {
    const own = await all();
    return { ...own, ...also(own) };
  });
  return api;
}

/** Answers that come when they are let go: `hold()`, and `go()` for all that wait. */
export function valve() {
  let isHeld = false;
  let waiting: (() => void)[] = [];
  return {
    hold: () => {
      isHeld = true;
    },
    go: () =>
      act(async () => {
        isHeld = false;
        for (const f of waiting) f();
        waiting = [];
        await Promise.resolve();
      }),
    pass: () =>
      isHeld ? new Promise<void>((resolve) => waiting.push(resolve)) : Promise.resolve(),
  };
}

export async function open(more = '', api?: StubApi, url = page(more)) {
  const app = renderApp(url, api === undefined ? {} : { api });
  await screen.findByRole('region', { name: 'What to find' });
  act(() => {
    resizeAll(1000, 400);
  });
  const query = () =>
    new URLSearchParams(app.router.state.location.search).get('q') ?? '{ nestedSetParent < 0 }';
  return { ...app, query };
}

export const list = () => within(screen.getByRole('region', { name: /^How each/ }));
export const picture = () =>
  within(screen.getByRole('region', { name: /by time and duration$/ }));
export const traces = () => within(screen.getByRole('region', { name: /^Traces/ }));
export const chips = () =>
  [...document.querySelectorAll('[data-chip]')].map((c) => c.textContent);
/** Whether the three parts show something that was asked for before. */
export const old = () =>
  ['groups', 'picture', 'traces'].filter((x) =>
    document.querySelector(`[data-${x}]`)?.hasAttribute('data-old'),
  );
