// unit:use-list: what a list says of itself, and when it reads (T07-041, SRF-091): late, failed and superseded answers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListedName, ListPage, ListsApi, NamesRequest } from '../../api/lists';
import { ApiError } from '../../api/types';
import { metricOf } from '../prom/metrics';
import { useFits, type PromScope } from '../prom/reads';
import { REST_MS } from './rest';
import { useList, type ListAsk, type ListScope } from './useList';
import { useLooked } from './useLooked';
import { useNumbers } from './useNumbers';

type Page = ListPage<ListedName>;
type Names = (ask: NamesRequest, signal: AbortSignal) => Promise<Page>;

const entry = (name: string): ListedName => ({ name, uses: 0, checked: true, many: false });
const page = (names: readonly string[], more: Partial<Page> = {}): Page => ({
  ...{ items: names.map(entry), listed: 'all', minFind: 1, missing: [] },
  ...more,
});
const LABELS = { kind: 'labels', matchers: [], filters: [] } as const;
const never = () => new Promise<never>(() => undefined);
const pick = (rows: readonly ListedName[], words: string) =>
  rows.filter((x) => x.name.includes(words));

function at(names: Names) {
  const queryClient = new QueryClient();
  const spy = vi.fn(names);
  const lists: ListsApi = {
    names: (_tenant, ask, signal) => spy(ask, signal ?? new AbortController().signal),
    values: never,
  };
  let now = 1_000;
  const s: ListScope = {
    ...{ queryClient, tenant: 't', range: 'now-1h' },
    window: () => ({ fromMs: now++, toMs: 9_000 }),
    lists: () => Promise.resolve(lists),
  };
  const wrapper = ({ children }: { readonly children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const list = (ask: ListAsk & { readonly kind: 'labels' } = LABELS, enabled = true) =>
    renderHook((p: { ask: typeof ask; enabled: boolean }) => useList(s, p.ask, p), {
      wrapper,
      initialProps: { ask, enabled },
    });
  const looked = (words = '') =>
    renderHook((p: { words: string }) => useLooked(s, LABELS, { ...p, enabled: true, pick }), {
      wrapper,
      initialProps: { words },
    });
  const numbers = (wanted: readonly string[]) =>
    renderHook(() => useNumbers(s, LABELS, wanted), { wrapper });
  const fits = (ask: ListAsk | null, names: readonly string[]) =>
    renderHook(
      () =>
        useFits(
          s as PromScope,
          ask,
          names.map((n) => metricOf(entry(n))),
        ),
      { wrapper },
    );
  return { fits, spy, list, looked, numbers, asks: () => spy.mock.calls.map((c) => c[0]) };
}
/** In steps, since what a time-out changes is drawn only after each. */
async function rest(ms: number): Promise<void> {
  const step = Math.max(10, ms / 20);
  for (let t = 0; t < ms; t += step)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.min(step, ms - t));
    });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('unit:use-list', () => {
  it('a card that nobody looks at reads nothing', async () => {
    const { spy, list } = at(() => Promise.resolve(page(['a'])));
    const h = list(LABELS, false);
    await rest(1_000);
    expect(spy).not.toHaveBeenCalled();
    h.rerender({ ask: LABELS, enabled: true });
    await waitFor(() => {
      expect(h.result.current).toMatchObject({ state: 'all', isHere: true, isAnswered: true });
    });
    expect(spy).toHaveBeenCalledOnce();
  });

  it('pages: as they were asked first, the times too, and none twice', async () => {
    const { list, asks } = at((a) =>
      Promise.resolve(
        a.after === undefined
          ? page(['a', 'b'], { next: 'n1', total: { n: 3, is: 'exact' } })
          : page(['b', 'c']),
      ),
    );
    const h = list();
    await waitFor(() => {
      expect(h.result.current.hasMore).toBe(true);
    });
    expect(h.result.current).toMatchObject({ state: 'all', isHere: false, total: { n: 3 } });
    act(() => {
      h.result.current.more();
      h.result.current.more();
    });
    await waitFor(() => {
      expect(h.result.current.isHere).toBe(true);
    });
    expect(h.result.current.rows.map((x) => x.name)).toEqual(['a', 'b', 'c']);
    const [first, second] = asks();
    expect(asks()).toHaveLength(2);
    expect(second).toEqual({ ...first, after: 'n1' });
  });

  it('a thousand rows are the most, and then it says that there are others', async () => {
    let n = 0;
    const { spy, list } = at(() => {
      n += 200;
      return Promise.resolve(
        page(
          Array.from({ length: 200 }, (_, i) => `l${String(n + i)}`),
          { next: String(n) },
        ),
      );
    });
    const h = list();
    for (let i = 1; i < 8; i++) {
      await rest(10);
      act(() => {
        h.result.current.more();
      });
    }
    await rest(10);
    expect(h.result.current).toMatchObject({ state: 'some', hasMore: false, isHere: false });
    expect([h.result.current.rows.length, spy.mock.calls.length]).toEqual([1_000, 5]);
  });

  it.each([
    [page([]), 'none'],
    [page(['a'], { listed: 'some' }), 'some'],
    [page(['a'], { listed: 'some', reason: 'many', minFind: 3 }), 'many'],
    [page(['a'], { listed: 'some', reason: 'refused' }), 'refused'],
    [new ApiError('unavailable', 'x'), 'failed'],
    [new ApiError('tooBroad', 'x'), 'refused'],
    [new ApiError('busy', 'x', { detail: { hint: { reason: 'superseded' } } }), 'busy'],
  ] as const)('state %#: %s', async (answer, state) => {
    const { list } = at(() =>
      answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer),
    );
    const h = list();
    await rest(state === 'busy' ? 6_000 : 50);
    expect(h.result.current.state).toBe(state);
  });

  it('a list that takes its time shows what is known meanwhile, and is asked again when it was late', async () => {
    let n = 0;
    const { list, asks } = at((a) => {
      if (a.wait === false)
        return Promise.resolve(page(['big'], { listed: 'some', reason: 'reading' }));
      const late = { listed: 'some', reason: 'slow', retryAt: Date.now() + 10_000 } as const;
      const answer = ++n === 1 ? page(['big'], late) : page(['a', 'big']);
      return new Promise((r) => setTimeout(r, 2_000, answer));
    });
    const h = list();
    await rest(200);
    expect([asks().length, h.result.current.state]).toEqual([1, 'reading']);
    await rest(300);
    expect(asks().map((a) => a.wait)).toEqual([undefined, false]);
    expect(h.result.current).toMatchObject({ state: 'reading', isAnswered: false });
    expect(h.result.current.rows.map((x) => x.name)).toEqual(['big']);
    await rest(2_000);
    expect(h.result.current.state).toBe('slow');
    await rest(13_000);
    expect(h.result.current).toMatchObject({ state: 'all', isHere: true });
    expect(asks()).toHaveLength(3);
  });

  it('by hand it is asked at once, and the server is told so', async () => {
    const { list, asks } = at(() =>
      Promise.resolve(page([], { listed: 'some', reason: 'refused' })),
    );
    const h = list();
    await rest(20);
    act(() => {
      h.result.current.retry();
    });
    await rest(20);
    expect(asks().map((a) => a.retry)).toEqual([undefined, true]);
  });

  it('other filters: nothing of the list before shows', async () => {
    const { list } = at((a) =>
      a.matchers.length === 0 ? Promise.resolve(page(['old'])) : never(),
    );
    const h = list();
    await rest(20);
    expect(h.result.current.rows).toHaveLength(1);
    const matchers = [{ label: 'x', op: '=' as const, value: '1' }];
    h.rerender({ ask: { ...LABELS, matchers }, enabled: true });
    await rest(20);
    expect(h.result.current).toMatchObject({ rows: [], state: 'reading', isAnswered: false });
  });
});

describe('unit:use-list with words', () => {
  const some = (names: readonly string[]) =>
    page(names, { next: 'n', total: { n: 9, is: 'exact' } });

  it('a whole list is searched here; one that isn’t at the source, once the keys rest', async () => {
    const whole = at(() => Promise.resolve(page(['ab', 'cd'])));
    const w = whole.looked();
    await rest(20);
    w.rerender({ words: 'cd' });
    expect(w.result.current).toMatchObject({
      rows: [{ name: 'cd' }],
      state: 'all',
      isAnswered: true,
    });
    w.rerender({ words: 'zz' });
    await rest(REST_MS + 20);
    expect([w.result.current.state, whole.asks().length]).toEqual(['none', 1]);

    const part = at((a) =>
      Promise.resolve(a.find === undefined ? some(['ab', 'b']) : page(['xab'])),
    );
    const h = part.looked();
    await rest(20);
    for (const words of ['a', 'ab']) {
      h.rerender({ words });
      await rest(50);
    }
    expect(h.result.current).toMatchObject({ rows: [{ name: 'ab' }], state: 'reading' });
    await rest(REST_MS + 20);
    expect(h.result.current.rows.map((x) => x.name)).toEqual(['ab', 'xab']);
    expect(h.result.current).toMatchObject({ state: 'all', isHere: true, isAnswered: true });
    expect(part.asks().map((a) => a.find)).toEqual([undefined, 'ab']);
  });

  it('an old answer never shows on a new text, and says nothing of it', async () => {
    const gone: string[] = [];
    const { looked } = at((a, signal) => {
      if (a.find === undefined) return Promise.resolve(some(['b']));
      if (a.wait !== false) signal.addEventListener('abort', () => gone.push(a.find ?? ''));
      return new Promise((r) => setTimeout(r, a.find === 'far' ? 800 : 50, page([`${a.find}1`])));
    });
    const h = looked();
    await rest(20);
    h.rerender({ words: 'far' });
    await rest(REST_MS + 100);
    h.rerender({ words: 'zeb' });
    await rest(REST_MS + 10);
    expect(gone).toEqual(['far']);
    expect(h.result.current).toMatchObject({ rows: [], state: 'reading' });
    await rest(1_000);
    expect(h.result.current.rows.map((x) => x.name)).toEqual(['zeb1']);
  });

  it('while somebody types no further page of the text before is read', async () => {
    const { looked, asks } = at((a) => Promise.resolve(some([`${a.find ?? 'a'}${a.after ?? ''}`])));
    const h = looked('ab');
    await rest(REST_MS + 50);
    expect(h.result.current.hasMore).toBe(true);
    const n = asks().length;
    h.rerender({ words: 'abc' });
    expect(h.result.current.hasMore).toBe(false);
    act(() => {
      h.result.current.more();
    });
    await rest(50);
    expect(asks()).toHaveLength(n);
  });

  it('too few letters for many: nothing is sent, and it says so', async () => {
    const { looked, asks } = at(() =>
      Promise.resolve(page(['b'], { listed: 'some', reason: 'many', minFind: 3 })),
    );
    const h = looked();
    await rest(20);
    h.rerender({ words: 'ab' });
    await rest(REST_MS + 50);
    expect(asks()).toHaveLength(1);
    expect(h.result.current).toMatchObject({ rows: [], state: 'many', minFind: 3 });
  });
});

describe('unit:use-list numbers', () => {
  it('twelve at a time, the next after them; those that had no turn again, but not for ever', async () => {
    const names = Array.from({ length: 14 }, (_, i) => `l${String(i)}`);
    const { numbers, asks } = at((a) => {
      const only = a.only ?? [];
      const items = only
        .slice(0, 5)
        .map((n) => ({ ...entry(n), values: { n: 2, is: 'exact' as const } }));
      const isWhole = only.length <= 5;
      const of = only.includes('l13') ? [] : items;
      return Promise.resolve(
        isWhole && of.length > 0
          ? { ...page([]), items: of }
          : { ...page([], { listed: 'some', reason: 'reading' }), items: of },
      );
    });
    const h = numbers(names);
    await rest(200);
    expect(asks().map((a) => a.only?.length)).toEqual([12]);
    expect(h.result.current.of.size).toBe(5);
    await rest(30_000);
    expect(h.result.current.of.size).toBe(14);
    expect(h.result.current.of.get('l13')).toBeNull();
    const n = asks().length;
    await rest(10_000);
    expect(asks()).toHaveLength(n);
  });
});

describe('unit:use-list those that don’t fit, where too many do to list them', () => {
  it('are told by name, twenty a request, and nobody is asked where the list tells', async () => {
    const names = Array.from({ length: 45 }, (_, i) => `m${String(i)}`);
    const isEven = (n: string) => Number(n.slice(1)) % 2 === 0;
    const { fits, asks } = at((a) => Promise.resolve(page((a.only ?? []).filter(isEven))));
    const none = fits(null, names);
    await rest(50);
    expect([none.result.current.size, asks().length]).toEqual([0, 0]);
    const matchers = [{ label: 'x', op: '=' as const, value: '1' }];
    const h = fits({ kind: 'metrics', matchers, filters: [] }, names);
    await rest(50);
    expect(asks().map((a) => [a.only?.length, a.matchers])).toEqual([
      [20, matchers],
      [20, matchers],
      [5, matchers],
    ]);
    expect(names.map((n) => h.result.current.get(n))).toEqual(names.map(isEven));
  });

  it('a source that is late tells nothing of those that it leaves out', async () => {
    const { fits } = at(() => Promise.resolve(page(['a'], { listed: 'some', reason: 'slow' })));
    const h = fits({ kind: 'metrics', matchers: [], filters: [] }, ['a', 'b']);
    await rest(50);
    expect([...h.result.current]).toEqual([['a', true]]);
  });
});
