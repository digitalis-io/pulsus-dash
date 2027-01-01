/** Shared steps of the tests of several queries on the PromQL page: a page whose queries all have two lines, and its parts. */
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, vi } from 'vitest';
import type { StubApi } from '../api/StubApi';
import type { RangeResult } from '../data/decode';
import { bodyRows, plannedAs, range, ser, W0 } from './exploreTestKit';
import { resizeAll } from './fakeResizeObserver';
import { listApi, openProm, row } from './promPageKit';

export interface Asked {
  readonly q: string;
  readonly fromMs: number;
  readonly signal: AbortSignal | undefined;
}
/** Two lines for every query, whose values are its length; `answer` instead for some. */
function answers(
  api: StubApi,
  answer: (
    q: string,
    fromMs: number,
    rate: boolean,
  ) => RangeResult | Error | Promise<RangeResult> | null = () => null,
): Asked[] {
  const asked: Asked[] = [];
  vi.spyOn(api, 'queryRange').mockImplementation((_t, req, signal) => {
    asked.push({ q: req.query, fromMs: req.fromMs, signal });
    const own = answer(req.query, req.fromMs, req.rate !== false);
    if (own instanceof Error) return Promise.reject(own);
    const at = req.fromMs - W0;
    const lines = ['x', 'y'].map((job, i) => {
      const s = ser(i + 1, { job }, [req.query.length, req.query.length + i]);
      return { ...s, timestamps: s.timestamps.map((t) => t + at) };
    });
    return Promise.resolve(own ?? { ...range(lines), planned: plannedAs(req.query) });
  });
  return asked;
}

export async function page(q?: string, extra = '', answer?: Parameters<typeof answers>[1]) {
  const { api, lists } = listApi();
  const session = api.getSession.bind(api);
  vi.spyOn(api, 'getSession').mockImplementation(async (...a) => {
    const s = await session(...a);
    return { ...s, permissions: [...(s.permissions ?? []), 'board.write', 'alert.rule.write'] };
  });
  const asked = answers(api, answer);
  const p = await openProm(q, { api, extra });
  act(() => {
    resizeAll(1000, 240);
  });
  const search_ = () => new URLSearchParams(p.router.state.location.search);
  return { ...p, lists, asked, all: () => search_().getAll('q'), params: search_ };
}
export const more = (...qs: string[]) => qs.map((q) => `&q=${encodeURIComponent(q)}`).join('');
export const settled = async (n: number) => {
  await waitFor(() => {
    expect(bodyRows()).toHaveLength(n);
  });
};
/** The box of a metric, which may stand among the others, a press away. */
export const tick = (name: string) =>
  row('metric', new RegExp(`(Add ${name} as|^${name} is query)`));
export const other = (letter: string) =>
  screen.findByRole('button', { name: new RegExp(`^Query ${letter}: `) });
export const inHand = () => document.querySelector('[data-in-hand]')?.textContent ?? null;
export const names = () => bodyRows().map((r) => within(r).getAllByRole('cell')[0]?.textContent);
export const button = (name: string) => screen.getByRole('button', { name });
export const undo = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
};
export const A = 'http_requests_in_flight';
export const B = 'payments_pool_waiting';
