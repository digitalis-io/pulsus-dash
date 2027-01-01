// unit:use-list: what a list says of itself, and when it reads (T07-041, SRF-091): late, failed and superseded answers.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListedName, ListPage, ListsApi, NamesRequest } from '../../api/lists';
import { ApiError } from '../../api/types';
import { metricOf } from '../prom/metrics';
import { useFits, type PromScope } from '../prom/reads';
import { REST_MS } from './rest';
import { useList, type ListAsk, type ListScope } from './useList';
import { useLooked } from './useLooked';
import { useNumbers } from './useNumbers';
import { leftOf, useListNote } from '../../pages/explore/browse/listWords';
import { TrayList } from '../../pages/explore/browse/TrayList';
import { useEnter } from '../../pages/explore/browse/useEnter';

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
  const search = (find: string) =>
    renderHook(() => useList(s, LABELS, { find, enabled: true }), { wrapper });
  const looked = (words = '') =>
    renderHook((p: { words: string }) => useLooked(s, LABELS, { ...p, enabled: true, pick }), {
      wrapper,
      initialProps: { words },
    });
  /** With other words, as the metrics have them. */
  const alike = (words = '') =>
    renderHook(
      (p: { words: string }) =>
        useLooked(s, LABELS, {
          ...{ ...p, enabled: true, alike: () => ['duration'] },
          pick: (rows, w) =>
            w === '' ? rows : rows.filter((x) => x.name.includes(w) || x.name.includes('duration')),
        }),
      { wrapper, initialProps: { words } },
    );
  /** The list as a card draws it. */
  function Drawn() {
    const v = useList(s, LABELS, { enabled: true });
    return (
      <>
        <TrayList
          {...{ id: 'x', label: 'x', pinned: [], about: '', onKey: () => false }}
          items={v.rows.map((r) => ({ key: r.name, height: 28 }))}
          row={(r) => <span role="gridcell">{r.key}</span>}
          onMore={v.more}
        />
        <button onClick={v.retry}>again</button>
      </>
    );
  }
  const draw = () => render(<Drawn />, { wrapper });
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
  return {
    fits,
    spy,
    list,
    search,
    looked,
    alike,
    draw,
    numbers,
    asks: () => spy.mock.calls.map((c) => c[0]),
  };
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
  cleanup();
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

describe('unit:use-list further pages', () => {
  it('one that fails is asked for again by hand alone', async () => {
    let isDown = false;
    const names = (from: string) => Array.from({ length: 30 }, (_, i) => `${from}${String(i)}`);
    const { draw, spy } = at(
      (a) =>
        new Promise((done, fail) => {
          setTimeout(() => {
            if (isDown) fail(new ApiError('unavailable', 'x'));
            else
              done(
                page(
                  names(a.after ?? 'a'),
                  a.after === 'c' ? {} : { next: a.after === undefined ? 'b' : 'c' },
                ),
              );
          }, 60);
        }),
    );
    const d = draw();
    await rest(200);
    const n = spy.mock.calls.length;
    isDown = true;
    const list = d.container.querySelector('[data-scroll-fade]') as HTMLElement;
    list.scrollTop = 10_000;
    fireEvent.scroll(list);
    await rest(6_000);
    expect(spy.mock.calls.length - n).toBe(1);
    isDown = false;
    fireEvent.click(d.getByRole('button', { name: 'again' }));
    await rest(300);
    expect(spy.mock.calls.length - n).toBe(2);
  });

  it('of another list than the first: it isn’t whole, and a name is still asked for', async () => {
    const { looked, asks } = at((a) =>
      Promise.resolve(
        a.find !== undefined
          ? page(['hidden'])
          : a.after === undefined
            ? page(['a'], { listed: 'some', reason: 'slow', next: 'n' })
            : page(['b'], { changed: true }),
      ),
    );
    const h = looked();
    await rest(20);
    act(() => {
      h.result.current.more();
    });
    await rest(20);
    expect(h.result.current).toMatchObject({ isHere: false, state: 'some' });
    h.rerender({ words: 'hidden' });
    await rest(REST_MS + 50);
    expect(asks().map((a) => a.find)).toContain('hidden');
    expect(h.result.current.rows.map((x) => x.name)).toEqual(['hidden']);
  });

  it('a list that was late offers to ask again, also once somebody has scrolled', async () => {
    const { list } = at((a) =>
      Promise.resolve(
        page([a.after ?? 'a'], {
          listed: 'some',
          reason: 'reading',
          ...(a.after ? {} : { next: 'n' }),
        }),
      ),
    );
    const h = list();
    await rest(20);
    act(() => {
      h.result.current.more();
    });
    await rest(20);
    const note = renderHook(() => useListNote(h.result.current));
    await rest(1_000);
    expect(note.result.current?.text).toBe('Still reading.');
    expect(note.result.current?.onRetry).toBeDefined();
  });

  it('“reading” is asked again when the server says', async () => {
    const { list, asks } = at(() =>
      Promise.resolve(
        page(['a'], { listed: 'some', reason: 'reading', retryAt: Date.now() + 9_000 }),
      ),
    );
    list();
    await rest(8_000);
    expect(asks()).toHaveLength(1);
    await rest(2_000);
    expect(asks()).toHaveLength(2);
  });

  it('how many there are is said as long as it is known, and never as fewer', async () => {
    const { list } = at(() =>
      Promise.resolve(
        page(
          Array.from({ length: 1_000 }, (_, i) => `l${String(i)}`),
          { next: 'n', total: { n: 5_000, is: 'exact' } },
        ),
      ),
    );
    const h = list();
    await rest(20);
    expect([h.result.current.hasMore, leftOf(h.result.current)]).toEqual([false, 4_000]);
    expect(leftOf({ ...h.result.current, total: { n: 5_000, is: 'at_least' } })).toBeNull();
    expect(leftOf({ ...h.result.current, total: null, state: 'slow' })).toBeNull();
    expect(leftOf({ ...h.result.current, total: null, state: 'all' })).toBe(0);
  });
});

describe('unit:use-list Enter that waits', () => {
  const entered = () => {
    const act_ = vi.fn();
    const field = document.body.appendChild(document.createElement('input'));
    field.focus();
    const h = renderHook(
      (p: { words: string; isDone: boolean }) => useEnter(p.words, p.isDone, act_),
      {
        initialProps: { words: 'api', isDone: false },
      },
    );
    act(() => {
      h.result.current();
    });
    return { ...h, act_ };
  };
  it('acts when the answer comes', () => {
    const h = entered();
    h.rerender({ words: 'api', isDone: true });
    expect(h.act_).toHaveBeenCalledOnce();
  });
  it.each([
    ['a press', () => fireEvent.click(document.body)],
    ['a key elsewhere', () => fireEvent.keyDown(document.body, { key: 'x' })],
  ])('%s ends it', (_what, other) => {
    const h = entered();
    other();
    h.rerender({ words: 'api', isDone: true });
    expect(h.act_).not.toHaveBeenCalled();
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

describe('unit:use-list with words: nothing is missed', () => {
  const some = (names: readonly string[], more: Partial<Page> = {}) =>
    page(names, { next: 'n', total: { n: 9, is: 'exact' }, ...more });

  it('what was found takes the place of the same that nobody had looked up', async () => {
    const { looked } = at((a) =>
      Promise.resolve(
        a.find === undefined
          ? { ...some([]), items: [{ ...entry('pay_failed'), checked: false }] }
          : { ...page([]), items: [{ ...entry('pay_failed'), series: { n: 3, is: 'exact' } }] },
      ),
    );
    const h = looked();
    await rest(20);
    h.rerender({ words: 'pay' });
    await rest(REST_MS + 50);
    expect(h.result.current.rows).toMatchObject([{ checked: true, series: { n: 3 } }]);
  });

  it('a search for other words that fails: it isn’t whole, and that one is asked again', async () => {
    let isDown = true;
    const { alike } = at((a) =>
      a.find === undefined
        ? Promise.resolve(some(['x']))
        : a.find === 'duration' && isDown
          ? Promise.reject(new ApiError('unavailable', 'x'))
          : Promise.resolve(page(a.find === 'duration' ? ['a_duration'] : [])),
    );
    const h = alike();
    await rest(20);
    h.rerender({ words: 'latency' });
    await rest(REST_MS + 100);
    expect(h.result.current).toMatchObject({ rows: [], state: 'failed', isHere: false });
    isDown = false;
    act(() => {
      h.result.current.retry();
    });
    await rest(50);
    expect(h.result.current.rows.map((x) => x.name)).toEqual(['a_duration']);
  });

  it('other words are looked for, however far somebody has scrolled', async () => {
    let n = 0;
    const { alike, asks } = at((a) => {
      if (a.find !== undefined)
        return Promise.resolve(page(a.find === 'duration' ? ['far_duration'] : []));
      n += 500;
      return Promise.resolve(some(Array.from({ length: 500 }, (_, i) => `l${String(n + i)}`)));
    });
    const h = alike();
    await rest(20);
    act(() => {
      h.result.current.more();
    });
    await rest(20);
    expect(h.result.current.state).toBe('some');
    h.rerender({ words: 'latency' });
    await rest(REST_MS + 100);
    expect(asks().map((a) => a.find)).toContain('duration');
    expect(h.result.current.rows.map((x) => x.name)).toEqual(['far_duration']);
  });

  it('a long text is sent and tried whole; only what the server takes is sent', async () => {
    const long = 'é'.repeat(200);
    const own = at(() => Promise.resolve(page([`${long}A`, `${long}B`])));
    const h = own.search(`${long}B`);
    await rest(50);
    expect(new TextEncoder().encode(own.asks()[0]?.find).length).toBeLessThanOrEqual(256);
    expect(own.asks()[0]?.find).toBe('é'.repeat(128));
    expect(h.result.current.rows.map((x) => x.name)).toEqual([`${long}B`]);
    const id = at(() => Promise.resolve(page([])));
    id.search('c'.repeat(80));
    await rest(50);
    expect(id.asks()[0]?.find).toHaveLength(80);
  });

  it('only the refusal of too few letters is one', async () => {
    const short = new ApiError('unknown', 'x', {
      fields: [{ pointer: '/find', messageKey: 'lists.find_short' }],
    });
    for (const [e, want] of [
      [new ApiError('unknown', 'HTTP 500'), { state: 'failed', minFind: 1 }],
      [short, { state: 'some', minFind: 3 }],
    ] as const) {
      const h = at(() => Promise.reject(e)).search('zz');
      await rest(50);
      expect(h.result.current).toMatchObject(want);
    }
  });
});

describe('unit:use-list numbers', () => {
  it('after a read that failed they are asked for again, in a while', async () => {
    let isDown = true;
    const { numbers, asks } = at((a) =>
      isDown
        ? Promise.reject(new ApiError('unavailable', 'x'))
        : Promise.resolve({
            ...page([]),
            items: (a.only ?? []).map((n) => ({
              ...entry(n),
              values: { n: 2, is: 'exact' as const },
            })),
          }),
    );
    const h = numbers(['a']);
    await rest(1_000);
    expect([h.result.current.failed, asks().length]).toEqual([true, 1]);
    isDown = false;
    await rest(30_000);
    expect(h.result.current).toMatchObject({ failed: false });
    expect(h.result.current.of.get('a')).toEqual({ n: 2, is: 'exact' });
  });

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
    expect([none.result.current.of.size, asks().length]).toEqual([0, 0]);
    const matchers = [{ label: 'x', op: '=' as const, value: '1' }];
    const h = fits({ kind: 'metrics', matchers, filters: [] }, names);
    await rest(50);
    expect(asks().map((a) => [a.only?.length, a.matchers])).toEqual([
      [20, matchers],
      [20, matchers],
      [5, matchers],
    ]);
    expect(names.map((n) => h.result.current.of.get(n))).toEqual(names.map(isEven));
  });

  it('a source that is late tells nothing of those that it leaves out', async () => {
    const { fits } = at(() => Promise.resolve(page(['a'], { listed: 'some', reason: 'slow' })));
    const h = fits({ kind: 'metrics', matchers: [], filters: [] }, ['a', 'b']);
    await rest(50);
    expect([...h.result.current.of]).toEqual([['a', true]]);
  });

  it('… and is asked again when it says so, or by hand', async () => {
    let n = 0;
    const { fits } = at(() => {
      n++;
      if (n === 1) return Promise.reject(new ApiError('unavailable', 'x'));
      const late = { listed: 'some', reason: 'slow', retryAt: Date.now() + 5_000 } as const;
      return Promise.resolve(n === 2 ? page([], late) : page(['a']));
    });
    const h = fits({ kind: 'metrics', matchers: [], filters: [] }, ['a', 'b']);
    await rest(50);
    expect(h.result.current).toMatchObject({ failed: true });
    act(() => {
      h.result.current.retry();
    });
    await rest(1_000);
    expect(h.result.current).toMatchObject({ failed: false });
    expect(h.result.current.of.size).toBe(0);
    await rest(6_000);
    expect([...h.result.current.of]).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });
});
