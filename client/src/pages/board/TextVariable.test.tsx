/** unit:text-variable (#888; SRF-017, T08-007, T08-008): the field of a text variable above the board. */
import { act, render as rtlRender, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import {
  createMemoryRouter,
  NavigationType,
  RouterProvider,
  UNSAFE_LocationContext as LocationContext,
  useLocation,
  type Location,
} from 'react-router';
import { describe, expect, it } from 'vitest';
import type { BoardVariable } from '../../api/types';
import { resolveVariables } from '../../boards/resolveVariables';
import type { VariableLists } from '../../boards/useVariableLists';
import { useBoardParams } from '../../state/useBoardParams';
import { createClock } from '../../state/clock';
import { ClockContext } from '../../state/useTimeContext';
import { T } from '../../test/renderApp';
import { renderRouted } from '../../test/routedHarness';
import { BoardFilterBar } from './BoardFilterBar';

const Q: BoardVariable = { name: 'q', label: 'Search', kind: 'text' };
const BASE = '/t/demo/board/b-1?from=now-1h&to=now&refresh=off';

function Host({ def }: { def: BoardVariable }) {
  const params = useBoardParams([], new Set([def.name]), new Set([def.name]));
  const states = resolveVariables([def], params.params.vars, new Map());
  const s = states.get(def.name);
  const lists: VariableLists = { states, lists: new Map(), retry: () => undefined };
  return (
    <>
      <BoardFilterBar variables={[]} defined={[def]} lists={lists} state={params} />
      <button type="button">Elsewhere</button>
      <output data-testid="sent">{JSON.stringify(s?.kind === 'ready' ? s.value : s?.kind)}</output>
    </>
  );
}

const field = (label = 'Search') => screen.getByRole<HTMLInputElement>('textbox', { name: label });
const sent = (): unknown => JSON.parse(screen.getByTestId('sent').textContent);

const marked = (): boolean => document.querySelector('[data-text-variable][data-waits]') !== null;

function mount(def: BoardVariable = Q, search = '') {
  const r = renderRouted(<Host def={def} />, { url: BASE + search });
  const user = userEvent.setup();
  let navigations = 0;
  r.router.subscribe(() => navigations++);
  const label = def.label === '' ? def.name : def.label;
  return {
    ...r,
    user,
    field: () => field(label),
    address: () => new URLSearchParams(r.router.state.location.search).get(`var-${def.name}`),
    sent,
    navigations: () => navigations,
  };
}

/**
 * The board of a slow machine under the app's kind of router, with a loader as its route has: the address changes at
 * once, and the board renders it only when it is let go. The bar's other parts are what they were until then.
 */
function slow(def: BoardVariable = Q, search = '') {
  let shown: Location | null = null;
  const waiting = new Set<() => void>();
  function Slow() {
    const now = useLocation();
    shown ??= now;
    const held = useSyncExternalStore(
      (tell) => {
        waiting.add(tell);
        return () => waiting.delete(tell);
      },
      () => shown ?? now,
    );
    return (
      <LocationContext.Provider value={{ location: held, navigationType: NavigationType.Push }}>
        <Host def={def} />
      </LocationContext.Provider>
    );
  }
  const router = createMemoryRouter(
    [{ id: 'board', path: '*', element: <Slow />, loader: () => Promise.resolve(null) }],
    { initialEntries: [BASE + search], hydrationData: { loaderData: { board: null } } },
  );
  let navigations = 0;
  let key = router.state.location.key;
  router.subscribe((s) => {
    if (s.location.key !== key) navigations++;
    key = s.location.key;
  });
  rtlRender(
    <QueryClientProvider client={new QueryClient()}>
      <ClockContext.Provider value={createClock(() => T)}>
        <RouterProvider router={router} />
      </ClockContext.Provider>
    </QueryClientProvider>,
  );
  const go = (to: string | number): Promise<void> =>
    act(() => (typeof to === 'number' ? router.navigate(to) : router.navigate(to)));
  return {
    user: userEvent.setup(),
    field,
    sent,
    go,
    navigations: () => navigations,
    address: () => new URLSearchParams(router.state.location.search).get('var-q'),
    /** The board renders the address. */
    release: () => {
      act(() => {
        shown = router.state.location;
        for (const tell of waiting) tell();
      });
    },
  };
}

describe('the field of a text variable on a slow board', () => {
  it('Enter, then Tab before the board has rendered: one history entry', async () => {
    const m = slow();
    await m.user.type(m.field(), 'abc{Enter}');
    expect([m.address(), m.sent()]).toEqual(['abc', { values: [''] }]);
    await m.user.keyboard('{Enter}');
    await m.user.tab();
    await m.user.tab();
    expect(m.navigations()).toBe(1);
    m.release();
    expect([m.sent(), m.field().value, m.navigations()]).toEqual([{ values: ['abc'] }, 'abc', 1]);
  });

  it('what is typed after Enter stays, and applies next', async () => {
    const m = slow();
    await m.user.type(m.field(), 'abc{Enter}def');
    expect(m.field()).toHaveValue('abcdef');
    m.release();
    expect([m.sent(), m.field().value]).toEqual([{ values: ['abc'] }, 'abcdef']);
    await m.user.keyboard('{Enter}');
    m.release();
    expect([m.sent(), m.navigations()]).toEqual([{ values: ['abcdef'] }, 2]);
  });

  it('two texts, one after the other: each once, and letters after both stay', async () => {
    const m = slow();
    await m.user.type(m.field(), 'a{Enter}b{Enter}c');
    expect(m.navigations()).toBe(2);
    m.release();
    expect([m.sent(), m.field().value, m.address()]).toEqual([{ values: ['ab'] }, 'abc', 'ab']);
  });

  it('back to what the board still shows is a change too', async () => {
    const m = slow(Q, '&var-q=old');
    await m.user.type(m.field(), 'er{Enter}{Backspace}{Backspace}{Enter}');
    expect([m.navigations(), m.address()]).toEqual([2, 'old']);
    m.release();
    expect([m.sent(), m.field().value]).toEqual([{ values: ['old'] }, 'old']);
  });

  it('Escape puts back the text that was sent, and another navigation shows its own', async () => {
    const m = slow(Q, '&var-q=old');
    await m.user.type(m.field(), 'er{Enter}x{Escape}');
    expect(m.field()).toHaveValue('older');
    await m.go(`${BASE}&var-q=other`);
    expect(m.field()).toHaveValue('other');
    await m.user.clear(m.field());
    await m.user.type(m.field(), 'older{Enter}');
    expect(m.address()).toBe('older');
  });

  it('Back before the board has rendered: the field says what applies, and sends the text again', async () => {
    const m = slow(Q, '&var-q=old');
    await m.user.type(m.field(), 'er{Enter}');
    await m.go(-1);
    m.release();
    expect([m.address(), m.sent(), m.field().value]).toEqual(['old', { values: ['old'] }, 'old']);
    expect(marked()).toBe(false);
    await m.user.type(m.field(), 'er');
    expect(marked()).toBe(true);
    await m.user.keyboard('{Enter}');
    expect(m.address()).toBe('older');
  });

  it('a, b and a in one render, then Back', async () => {
    const m = slow(Q, '&var-q=old');
    await m.user.clear(m.field());
    await m.user.type(m.field(), 'a{Enter}{Backspace}b{Enter}{Backspace}a{Enter}');
    m.release();
    expect([m.address(), m.sent(), m.field().value]).toEqual(['a', { values: ['a'] }, 'a']);
    await m.go(-1);
    m.release();
    expect([m.address(), m.sent(), m.field().value]).toEqual(['b', { values: ['b'] }, 'b']);
    expect(marked()).toBe(false);
  });

  it('on the way to another page the field stays as it is', async () => {
    const m = slow(Q, '&var-q=old');
    await m.go('/t/demo/boards');
    expect(m.field()).toHaveValue('old');
  });
});

describe('the field of a text variable', () => {
  it('sends nothing while typing; Enter applies, once', async () => {
    const m = mount();
    expect(m.field()).toHaveValue('');
    expect(m.sent()).toEqual({ values: [''] });
    await m.user.type(m.field(), 'time.out');
    expect([m.navigations(), m.address()]).toEqual([0, null]);
    await m.user.keyboard('{Enter}');
    expect([m.navigations(), m.address()]).toEqual([1, 'time.out']);
    expect(m.sent()).toEqual({ values: ['time.out'] });
    expect(m.field()).toHaveFocus();
    // The same text again, and leaving the field: nothing new to say.
    await m.user.keyboard('{Enter}');
    await m.user.tab();
    await m.user.tab();
    expect(m.navigations()).toBe(1);
  });

  it('applies on leaving the field', async () => {
    const m = mount();
    await m.user.type(m.field(), 'x');
    await m.user.click(screen.getByRole('button', { name: 'Elsewhere' }));
    expect([m.navigations(), m.address()]).toEqual([1, 'x']);
  });

  it('Escape puts back what applies', async () => {
    const m = mount(Q, '&var-q=old');
    await m.user.type(m.field(), 'er');
    expect(m.field()).toHaveValue('older');
    await m.user.keyboard('{Escape}');
    expect(m.field()).toHaveValue('old');
    await m.user.tab();
    expect(m.navigations()).toBe(0);
  });

  it('clears a default, and the empty text stays in the address', async () => {
    const m = mount({ ...Q, default: ['$$err'] });
    expect(m.field()).toHaveValue('$err');
    await m.user.click(screen.getByRole('button', { name: 'Clear Search' }));
    expect([m.navigations(), m.address(), m.field().value]).toEqual([1, '', '']);
    expect(m.sent()).toEqual({ values: [''] });
    expect(m.field()).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Clear Search' })).toBeNull();
    act(() => {
      void m.router.navigate(-1);
    });
    expect(await screen.findByDisplayValue('$err')).toBe(m.field());
  });

  it('clearing what was only typed applies once', async () => {
    const m = mount(Q, '&var-q=old');
    await m.user.type(m.field(), 'er');
    await m.user.click(screen.getByRole('button', { name: 'Clear Search' }));
    expect([m.navigations(), m.address()]).toEqual([1, '']);
  });

  it('a text of $ and $__all is that text', async () => {
    const m = mount();
    await m.user.type(m.field(), '$__all{Enter}');
    expect(m.address()).toBe('$$__all');
    expect(m.sent()).toEqual({ values: ['$__all'] });
    expect(m.field()).toHaveValue('$__all');
  });

  it('holds 200 characters and no control', async () => {
    const m = mount();
    await m.user.click(m.field());
    await m.user.paste(`a\tb${'😀'.repeat(250)}`);
    expect(Array.from(m.field().value)).toHaveLength(200);
    expect(m.field().value.startsWith('ab😀')).toBe(true);
  });

  it('a pattern that isn’t closed isn’t applied, and the field says why', async () => {
    const m = mount({ ...Q, pattern: true }, '&var-q=a');
    expect(m.sent()).toEqual({ all: '(?:a)' });
    await m.user.type(m.field(), '|(b{Enter}');
    expect([m.navigations(), m.address(), m.field().value]).toEqual([0, 'a', 'a|(b']);
    expect(m.field()).toBeInvalid();
    expect(m.field()).toHaveAccessibleDescription(/A \( or \[ is not closed/);
    await m.user.type(m.field(), ')');
    expect(m.field()).toBeValid();
    await m.user.keyboard('{Enter}');
    expect(m.sent()).toEqual({ all: '(?:a|(b))' });
  });

  it('one that came with the address says so at once, and is not sent', () => {
    const m = mount({ ...Q, pattern: true }, '&var-q=a)|(b');
    expect(m.sent()).toBe('failed');
    expect(m.field()).toHaveValue('a)|(b');
    expect(m.field()).toHaveAccessibleDescription(/A \) has no \(/);
  });

  it('an address that gets too long: the text stays, with the reason', async () => {
    const m = mount(Q, `&f=a=${'x'.repeat(190)}`.repeat(1) + `&zz=${'y'.repeat(3500)}`);
    await m.user.click(m.field());
    await m.user.paste('é'.repeat(200));
    await m.user.keyboard('{Enter}');
    expect([m.navigations(), m.address(), m.field().value.length]).toEqual([0, null, 200]);
    expect(m.field()).toBeInvalid();
    expect(m.field().getAttribute('aria-describedby')).not.toBeNull();
  });

  it('is named by its label, else its name, and passes axe', async () => {
    const m = mount({ ...Q, label: '', pattern: true }, '&var-q=a');
    expect(m.field()).toHaveAccessibleDescription(/Regular expression/);
    const r = await axe.run(m.view.container, { rules: { region: { enabled: false } } });
    expect(r.violations).toEqual([]);
  });
});
