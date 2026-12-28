/** `unit:leave-guard` (#60): whoever holds the page is heard, in whatever order they came. */
import { act, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { expect, it, vi } from 'vitest';
import { useLeaveGuard } from './leaveGuard';

function Holder({ name, on, refuse }: { name: string; on: boolean; refuse?: () => void }) {
  const guard = useLeaveGuard(on, refuse === undefined ? {} : { refuse });
  return guard.asked ? (
    <div role="dialog" aria-label={name}>
      <button onClick={guard.leave}>leave {name}</button>
      <button onClick={guard.stay}>stay {name}</button>
    </div>
  ) : null;
}
async function start(holders: React.ReactNode) {
  const router = createMemoryRouter(
    [
      { path: '/first', element: <p>first</p> },
      { path: '/page', element: <>{holders}</> },
    ],
    { initialEntries: ['/first', '/page'], initialIndex: 1 },
  );
  const view = render(<RouterProvider router={router} />);
  return {
    view,
    at: () => router.state.location.pathname + router.state.location.search,
    go: (to: string | number) =>
      act(() => (typeof to === 'number' ? router.navigate(to) : router.navigate(to))),
    press: (name: string) =>
      act(() => {
        screen.getByRole('button', { name }).click();
        return Promise.resolve();
      }),
  };
}
const asked = () => screen.queryAllByRole('dialog').map((d) => d.getAttribute('aria-label'));

it.each([
  ['before', [true, false]],
  ['after', [false, true]],
])('one that doesn’t hold hides none that came %s it', async (_, on) => {
  const t = await start(on.map((x, i) => <Holder key={i} name={x ? 'page' : 'idle'} on={x} />));
  for (const to of [-1, '/first']) {
    await t.go(to);
    expect(t.at()).toBe('/page');
    expect(asked()).toEqual(['page']);
    await t.press('stay page');
    expect(asked()).toEqual([]);
  }
  await t.go('/page?x=1'); // the same page
  expect(t.at()).toBe('/page?x=1');
  await t.go('/first');
  await t.press('leave page');
  expect(t.at()).toBe('/first');
});

it('all have to agree, the last one first, and Back asked twice asks them all again', async () => {
  const t = await start([
    <Holder key="a" name="a" on />,
    <Holder key="b" name="b" on />,
    <Holder key="c" name="c" on={false} />,
  ]);
  await t.go(-1);
  expect(asked()).toEqual(['b']);
  await t.press('leave b');
  expect(asked()).toEqual(['a']);
  await t.press('stay a');
  expect(t.at()).toBe('/page');
  await t.go(-1);
  await t.press('leave b');
  await t.go(-1);
  expect(asked()).toEqual(['b']);
  await t.press('leave b');
  await t.press('leave a');
  expect(t.at()).toBe('/first');
});

it('one that refuses is told and nobody is asked, on the same page too', async () => {
  const refuse = vi.fn();
  const t = await start([
    <Holder key="r" name="r" on refuse={refuse} />,
    <Holder key="a" name="a" on />,
  ]);
  for (const to of [-1, '/first', '/page?x=1']) await t.go(to);
  expect(refuse).toHaveBeenCalledTimes(3);
  expect(asked()).toEqual([]);
  expect(t.at()).toBe('/page');
});

it('nobody holds: the page leaves', async () => {
  const t = await start([
    <Holder key="a" name="a" on={false} />,
    <Holder key="b" name="b" on={false} />,
  ]);
  await t.go(-1);
  expect(t.at()).toBe('/first');
});
