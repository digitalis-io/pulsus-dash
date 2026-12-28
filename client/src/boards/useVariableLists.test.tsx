/** unit:variable-lists (SRF-017, plan #289 §4.3): the lists in spec order, chained. */
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { QueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import {
  ApiError,
  type BoardVariable,
  type VariableValues,
  type VariableValuesRequest,
} from '../api/types';
import { ApiContext } from '../app/providers';
import { createClock, type Clock } from '../state/clock';
import { T } from '../test/renderApp';
import { renderRouted } from '../test/routedHarness';
import { useVariableLists, type VariableLists } from './useVariableLists';

const URL1 = '/?from=2026-11-19T12:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=off';
const URL2 = '/?from=2026-11-19T13:00:00.000Z&to=2026-11-19T14:00:00.000Z&refresh=off';
const REL1 = '/?from=now-1h&to=now&refresh=30s';
const REL2 = '/?from=now-6h&to=now&refresh=30s';

function q(
  name: string,
  text: string,
  refresh: 'load' | 'timeChange' = 'timeChange',
): BoardVariable {
  return {
    name,
    label: name.toUpperCase(),
    kind: 'query',
    query: { lang: 'promql', text },
    multi: true,
    includeAll: false,
    sort: 'none',
    refresh,
  };
}
const A = q('a', 'label_values(a)');
const B = q('b', 'label_values(x{a=~"$a"}, b)');
const C = q('c', 'label_values(x{b=~"$b"}, c)');

interface Call {
  readonly req: VariableValuesRequest;
  readonly signal: AbortSignal | undefined;
  resolve(values: readonly string[]): void;
  reject(e: unknown): void;
}

function mount(
  defs: readonly BoardVariable[],
  address: ReadonlyMap<string, readonly string[]> = new Map(),
  legacy: readonly string[] = [],
  o: { url?: string; clock?: Clock } = {},
) {
  const api = new StubApi();
  const calls: Call[] = [];
  vi.spyOn(api, 'variableValues').mockImplementation(
    (_tenant, req, signal) =>
      new Promise<VariableValues>((resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
        calls.push({
          req,
          signal,
          resolve: (values) => {
            resolve({ planned: { label: '', match: null }, values, truncated: false });
          },
          reject,
        });
      }),
  );
  const out: {
    lists: VariableLists | null;
    setAddress: (a: ReadonlyMap<string, readonly string[]>) => void;
    setTenant: (t: string) => void;
    unmount: () => void;
  } = {
    lists: null,
    setAddress: () => undefined,
    setTenant: () => undefined,
    unmount: () => undefined,
  };
  function Host() {
    const [addr, setAddr] = useState(address);
    const [tenant, setTenant] = useState('demo');
    out.setAddress = setAddr;
    out.setTenant = setTenant;
    const l = useVariableLists({
      tenant,
      uid: 'b-1',
      defs,
      address: addr,
      legacy,
      timeReady: true,
    });
    out.lists = l;
    return <p>{[...l.states].map(([n, s]) => `${n}:${s.kind}`).join(' ')}</p>;
  }
  function Toggle() {
    const [on, set] = useState(true);
    out.unmount = () => {
      set(false);
    };
    return on ? <Host /> : <p>off</p>;
  }
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const r = renderRouted(
    <ApiContext.Provider value={api}>
      <Toggle />
    </ApiContext.Provider>,
    { url: o.url ?? URL1, queryClient, ...(o.clock === undefined ? {} : { clock: o.clock }) },
  );
  return { ...r, calls, out };
}

const names = (calls: readonly Call[]) =>
  calls.map((c) => /label_values\((?:.*, )?(\w+)\)/.exec(c.req.query)?.[1]);

describe('unit:variable-lists', () => {
  it('#649: a chosen selection is ready while the list it depends on is in flight', async () => {
    // A takes its first listed value (it needs its list); B's address value does not need A's list,
    // so B is ready and C's list goes out with it; B's own list waits for A's value.
    const b: BoardVariable = { ...B, default: ['$__all'], includeAll: true };
    const { calls } = mount([A, b, C], new Map([['b', ['b9']]]));
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'c']);
    });
    expect(calls[1]?.req.vars).toEqual({ b: { values: ['b9'] } });
    expect(screen.getByText('a:loading b:ready c:loading')).toBeTruthy();
  });

  it('fetches B after A is ready, then C', async () => {
    const { calls } = mount([A, B, C]);
    await waitFor(() => {
      expect(names(calls)).toEqual(['a']);
    });
    await act(async () => {
      calls[0]?.resolve(['a1', 'a2']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'b']);
    });
    expect(calls[1]?.req.vars).toEqual({ a: { values: ['a1'] } });
    expect(calls[1]?.req.limit).toBe(1000);
    await act(async () => {
      calls[1]?.resolve(['b1']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'b', 'c']);
    });
    expect(calls[2]?.req.vars).toEqual({ b: { values: ['b1'] } });
  });

  it('A fails: B and C wait unfetched; Retry fetches A, B, C in order', async () => {
    const { calls, out } = mount([A, B, C]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await act(async () => {
      calls[0]?.reject(new Error('down'));
      await Promise.resolve();
    });
    await screen.findByText('a:failed b:waiting c:waiting');
    expect(out.lists?.states.get('b')).toEqual({ kind: 'waiting', on: 'a' });
    expect(calls).toHaveLength(1);
    act(() => {
      out.lists?.retry('a');
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await act(async () => {
      calls[1]?.resolve(['a1']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'a', 'b']);
    });
    await act(async () => {
      calls[2]?.resolve(['b1']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'a', 'b', 'c']);
    });
  });

  it('A empty: B waits', async () => {
    const { calls } = mount([A, B]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await act(async () => {
      calls[0]?.resolve([]);
      await Promise.resolve();
    });
    await screen.findByText('a:unset b:waiting');
    expect(calls).toHaveLength(1);
  });

  it('a change of A refetches B and C', async () => {
    const { calls, out } = mount([A, B, C]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await act(async () => {
      calls[0]?.resolve(['a1', 'a2']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await act(async () => {
      calls[1]?.resolve(['b1']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    await act(async () => {
      calls[2]?.resolve(['c1']);
      await Promise.resolve();
    });
    act(() => {
      out.setAddress(new Map([['a', ['a2']]]));
    });
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'b', 'c', 'b']);
    });
    expect(calls[3]?.req.vars).toEqual({ a: { values: ['a2'] } });
    await act(async () => {
      calls[3]?.resolve(['b2']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'b', 'c', 'b', 'c']);
    });
    expect(calls[4]?.req.vars).toEqual({ b: { values: ['b2'] } });
  });

  it('a window change: load sends nothing, timeChange one request', async () => {
    const load = q('l', 'label_values(l)', 'load');
    const change = q('t', 'label_values(t)', 'timeChange');
    const { calls, router } = mount([load, change]);
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await act(async () => {
      calls[0]?.resolve(['1']);
      calls[1]?.resolve(['1']);
      await Promise.resolve();
    });
    await act(async () => {
      await router.navigate(URL2);
    });
    await waitFor(() => {
      expect(names(calls)).toEqual(['l', 't', 't']);
    });
    expect(calls[2]?.req.fromMs).toBe(Date.UTC(2026, 10, 19, 13));
    expect(calls[0]?.req.fromMs).toBe(Date.UTC(2026, 10, 19, 12));
  });

  it('a refresh tick sends no timeChange request; a range change sends one', async () => {
    let now = T;
    const clock = createClock(() => now);
    const change = q('t', 'label_values(t)', 'timeChange');
    const { calls, router } = mount([change], new Map(), [], { url: REL1, clock });
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await act(async () => {
      calls[0]?.resolve(['1']);
      await Promise.resolve();
    });
    // Two auto-refresh ticks: the relative window moves, the range does not change.
    for (let i = 0; i < 2; i++) {
      await act(async () => {
        now += 30_000;
        clock.tick();
        await new Promise((r) => setTimeout(r, 0));
      });
    }
    expect(calls).toHaveLength(1);
    await act(async () => {
      await router.navigate(REL2);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(calls[1]?.req.toMs).toBe(T + 60_000);
    expect(calls[1]?.req.fromMs).toBe(T + 60_000 - 6 * 3_600_000);
  });

  it('a reload keeps the value while it loads; an identical list keeps the states', async () => {
    const change = q('t', 'label_values(t)', 'timeChange');
    const { calls, router, out } = mount([change]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await act(async () => {
      calls[0]?.resolve(['x', 'y']);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(out.lists?.states.get('t')?.kind).toBe('ready');
    });
    const before = out.lists?.states;
    await act(async () => {
      await router.navigate(URL2);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    // The new window's list loads: the panels keep the value they run with.
    expect(out.lists?.states.get('t')?.kind).toBe('ready');
    await act(async () => {
      calls[1]?.resolve(['x', 'y']);
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(out.lists?.states).toBe(before);
  });

  it('a zone change on an absolute range and a return to an earlier range fetch again', async () => {
    const change = q('t', 'label_values(t)', 'timeChange');
    const { calls, router, out } = mount([change]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await act(async () => {
      calls[0]?.resolve(['x']);
      await Promise.resolve();
    });
    // The zone: the same milliseconds, a new range.
    await act(async () => {
      await router.navigate(`${URL1}&tz=UTC`);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(calls[1]?.req.fromMs).toBe(calls[0]?.req.fromMs);
    // The previous list stays while the new one loads.
    expect(out.lists?.states.get('t')?.kind).toBe('ready');
    await act(async () => {
      calls[1]?.resolve(['x']);
      await Promise.resolve();
    });
    // Another range, then back to the first: each change fetches.
    await act(async () => {
      await router.navigate(URL2);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    await act(async () => {
      calls[2]?.resolve(['y']);
      await Promise.resolve();
    });
    await act(async () => {
      await router.navigate(URL1);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(4);
    });
    expect(calls[3]?.req.fromMs).toBe(calls[0]?.req.fromMs);
    expect(out.lists?.states.get('t')?.kind).toBe('ready');
  });

  it('a tenant switch aborts the request in flight and asks the new tenant', async () => {
    const { calls, out } = mount([A]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    act(() => {
      out.setTenant('demo2');
    });
    await waitFor(() => {
      expect(calls[0]?.signal?.aborted).toBe(true);
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
  });

  it('a legacy reference takes its URL value, and a new value refetches (review r1)', async () => {
    const J = q('j', 'label_values(up{job="$job"}, instance)');
    const { calls, out } = mount([J], new Map([['job', ['api']]]), ['job']);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    expect(calls[0]?.req.vars).toEqual({ job: 'api' });
    act(() => {
      out.setAddress(new Map([['job', ['web']]]));
    });
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(calls[1]?.req.vars).toEqual({ job: 'web' });
    // Without a value the list waits for it, unfetched.
    act(() => {
      out.setAddress(new Map());
    });
    await waitFor(() => {
      expect(out.lists?.states.get('j')).toEqual({ kind: 'waiting', on: 'job' });
    });
    expect(calls).toHaveLength(2);
  });

  it('the language is part of the key (review r1)', async () => {
    const first = mount([q('l', 'label_values(a)')]);
    await waitFor(() => {
      expect(first.calls).toHaveLength(1);
    });
    const keys = first.queryClient
      .getQueryCache()
      .getAll()
      .map((x) => x.queryKey);
    expect(keys).toContainEqual(
      expect.arrayContaining(['varValues', 'l', 'promql', 'label_values(a)']),
    );
  });

  it('unmount aborts the request in flight', async () => {
    const { calls, out } = mount([A]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    act(() => {
      out.unmount();
    });
    await waitFor(() => {
      expect(calls[0]?.signal?.aborted).toBe(true);
    });
  });
});

describe('unit:busy-retry (variables, #826)', () => {
  const busy = () => new ApiError('busy', 'too many queries');
  /** Past the first wait (0.5 s, no spread here). */
  const SOON = { timeout: 1_500 };
  const settle = (f: () => void) =>
    act(async () => {
      f();
      await Promise.resolve();
    });
  const pause = (ms: number) =>
    act(async () => {
      await new Promise((r) => setTimeout(r, ms));
    });

  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('a refused list is asked for again: loading meanwhile, then its dependent loads', async () => {
    const { calls, out } = mount([A, B]);
    await waitFor(() => {
      expect(names(calls)).toEqual(['a']);
    });
    await settle(() => calls[0]?.reject(busy()));
    await pause(200);
    // Not failed: what uses either shows Loading, and nothing else is sent.
    expect([...(out.lists?.states.values() ?? [])].map((s) => s.kind)).toEqual([
      'loading',
      'loading',
    ]);
    expect(out.lists?.lists.get('a')?.status).toBe('loading');
    expect(calls).toHaveLength(1);
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'a']);
    }, SOON);
    expect(calls[1]?.req).toEqual(calls[0]?.req);
    await settle(() => calls[1]?.resolve(['a1']));
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'a', 'b']);
    });
    expect(calls[2]?.req.vars).toEqual({ a: { values: ['a1'] } });
  });

  it('a refused dependent is asked for again, not the one before it', async () => {
    const { calls } = mount([A, B]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await settle(() => calls[0]?.resolve(['a1']));
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    await settle(() => calls[1]?.reject(busy()));
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'b', 'b']);
    }, SOON);
    await settle(() => calls[2]?.resolve(['b1']));
    await screen.findByText('a:ready b:ready');
  });

  it('after the last refusal the list has failed, and Retry asks again', async () => {
    const { calls, out } = mount([A, B]);
    for (let n = 1; n <= 4; n++) {
      await waitFor(
        () => {
          expect(calls).toHaveLength(n);
        },
        { timeout: 3_000 },
      );
      await settle(() => calls[n - 1]?.reject(busy()));
    }
    await screen.findByText('a:failed b:waiting');
    expect(out.lists?.lists.get('a')?.status).toBe('failed');
    act(() => {
      out.lists?.retry('a');
    });
    await waitFor(() => {
      expect(calls).toHaveLength(5);
    });
    await settle(() => calls[4]?.resolve(['a1']));
    await waitFor(() => {
      expect(names(calls).at(-1)).toBe('b');
    });
  }, 10_000);

  it('leaving the board ends the wait; another error is not asked for again', async () => {
    const left = mount([A]);
    await waitFor(() => {
      expect(left.calls).toHaveLength(1);
    });
    await settle(() => left.calls[0]?.reject(busy()));
    await pause(100);
    expect(left.out.lists?.states.get('a')?.kind).toBe('loading');
    act(() => {
      left.out.unmount();
    });
    await pause(700);
    expect(left.calls).toHaveLength(1);
    left.view.unmount();

    const { calls } = mount([A]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await settle(() => calls[0]?.reject(new ApiError('unavailable', 'down')));
    await screen.findByText('a:failed');
    await pause(700);
    expect(calls).toHaveLength(1);
  });

  it('a change of the variable before it ends the wait of the old list', async () => {
    const { calls, out } = mount([A, B], new Map([['a', ['a1']]]));
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'b']);
    });
    await settle(() => calls[0]?.resolve(['a1', 'a2']));
    await settle(() => calls[1]?.reject(busy()));
    act(() => {
      out.setAddress(new Map([['a', ['a2']]]));
    });
    await waitFor(() => {
      expect(calls).toHaveLength(3);
    });
    expect(calls[2]?.req.vars).toEqual({ a: { values: ['a2'] } });
    await settle(() => calls[2]?.resolve(['b2']));
    await pause(700);
    expect(calls).toHaveLength(3);
  });
});

// #888 A3f: a variable whose All is its listed values, in another variable's query.
describe('unit:variable-lists: a listed All', () => {
  const ALL_A: BoardVariable = {
    ...A,
    includeAll: true,
    allMode: 'listed',
    default: ['$__all'],
  };
  const answer = async (c: Call | undefined, values: readonly string[]) => {
    await act(async () => {
      c?.resolve(values);
      await Promise.resolve();
    });
  };
  const many = Array.from({ length: 201 }, (_, i) => `a${String(i)}`);

  it('its values go out once its list is in', async () => {
    const { calls } = mount([ALL_A, B]);
    await waitFor(() => {
      expect(names(calls)).toEqual(['a']);
    });
    await answer(calls[0], ['a2', 'a1']);
    await waitFor(() => {
      expect(names(calls)).toEqual(['a', 'b']);
    });
    expect(calls[1]?.req.vars).toEqual({ a: { values: ['a1', 'a2'] } });
  });

  it('nothing goes out for an empty list, nor for one that failed', async () => {
    const { calls } = mount([ALL_A, B]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await answer(calls[0], []);
    await screen.findByText('a:empty b:waiting');
    expect(calls).toHaveLength(1);
    cleanup();
    const failed = mount([ALL_A, B]);
    await waitFor(() => {
      expect(failed.calls).toHaveLength(1);
    });
    await act(async () => {
      failed.calls[0]?.reject(new Error('down'));
      await Promise.resolve();
    });
    await screen.findByText('a:failed b:waiting');
    expect(failed.calls).toHaveLength(1);
  });

  it('too many: every value of the label where the query allows it, else nothing', async () => {
    const whole = mount([ALL_A, B]);
    await waitFor(() => {
      expect(whole.calls).toHaveLength(1);
    });
    await answer(whole.calls[0], many);
    await waitFor(() => {
      expect(names(whole.calls)).toEqual(['a', 'b']);
    });
    expect(whole.calls[1]?.req.vars).toEqual({ a: { all: '.+' } });
    cleanup();
    const part = mount([ALL_A, q('b', 'label_values(x{a!~"$a"}, b)')]);
    await waitFor(() => {
      expect(part.calls).toHaveLength(1);
    });
    await answer(part.calls[0], many);
    await screen.findByText('a:ready b:waiting');
    expect(part.calls).toHaveLength(1);
  });

  it('a list too long for a metric list’s URL alone: every value, said on the list; logs send it', async () => {
    const long = Array.from({ length: 200 }, (_, i) => `a${String(i)}${'x'.repeat(41)}`);
    const { calls, out } = mount([ALL_A, B]);
    await waitFor(() => {
      expect(calls).toHaveLength(1);
    });
    await answer(calls[0], long);
    await waitFor(() => {
      expect(calls).toHaveLength(2);
    });
    expect(calls[1]?.req.vars).toEqual({ a: { all: '.+' } });
    await answer(calls[1], ['b1']);
    await waitFor(() => {
      expect(out.lists?.lists.get('b')).toMatchObject({ values: ['b1'], every: ['a'] });
    });
    // A panel still gets the values themselves.
    expect(out.lists?.states.get('a')).toMatchObject({ value: { values: [...long].sort() } });
    cleanup();
    const text = 'label_values({a!~"$a"}, b)';
    const logs = mount([ALL_A, { ...B, query: { lang: 'logql', text } }]);
    await waitFor(() => {
      expect(logs.calls).toHaveLength(1);
    });
    await answer(logs.calls[0], long);
    await waitFor(() => {
      expect(logs.calls).toHaveLength(2);
    });
    expect(logs.calls[1]?.req.vars).toEqual({ a: { values: [...long].sort() } });
  });
});
