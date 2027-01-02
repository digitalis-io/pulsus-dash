/**
 * `unit:panel-shown-menu` (VIZ-153): the menu in a panel's head. What is chosen there holds on this page alone and asks for
 * nothing anew; the panel's own `shown` is what it begins with.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import type { RangeResult } from '../../data/decode';
import type { FrameData } from '../../data/frames';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { openBoard, ready, reqs, settled, show } from '../../test/boardPanelKit';
import { panelOf } from '../../test/boardTestKit';
import { plannedAs, range, ser } from '../../test/exploreTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});
afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
});

const answer = (n: number, rank?: object) => (): Promise<RangeResult> =>
  Promise.resolve(
    range(
      Array.from({ length: n }, (_, i) => ser(i + 1, { pod: `p${String(i)}` }, [i, i])),
      undefined,
      plannedAs('x', rank as never),
    ),
  );
async function board(vis: DataPanelSpec['vis'], given: () => Promise<RangeResult>, text = 'x') {
  const p: DataPanelSpec = {
    id: 'p-1',
    title: 'Pods',
    grid: { x: 0, y: 0, w: 6, h: 8 },
    query: { lang: 'promql', text },
    vis,
  };
  const t = openBoard([p]);
  t.range.mockImplementation(given);
  await ready(p.title);
  show(p.title);
  await settled(t, p.title);
  return t;
}
const menu = () => within(panelOf('Pods')).getByRole('button', { name: /^Series shown in Pods/ });
const drawn = (t: Awaited<ReturnType<typeof board>>): number => {
  const d = t.engine.frames.at(-1)?.last('setData')?.[0] as FrameData | undefined;
  return d?.kind === 'series' ? d.series.length : -1;
};
const choose = async (what: string) => {
  const user = userEvent.setup();
  await user.click(menu());
  await user.click(await screen.findByRole('menuitemradio', { name: what }));
};

it('cuts at once, and asks for nothing', async () => {
  const t = await board({ kind: 'line' }, answer(30));
  expect(menu()).toHaveAccessibleName('Series shown in Pods: All 30');
  const asked = reqs(t).length;
  await choose('Top 10');
  expect(menu()).toHaveAccessibleName('Series shown in Pods: Top 10 of 30 by average');
  await waitFor(() => {
    expect(drawn(t)).toBe(10);
  });
  await choose('Range');
  expect(menu()).toHaveAccessibleName('Series shown in Pods: Range of 30');
  await waitFor(() => {
    expect(drawn(t)).toBe(3);
  });
  expect(reqs(t)).toHaveLength(asked);
});

it('begins with what the panel has', async () => {
  const t = await board({ kind: 'line', shown: 'top20' }, answer(30));
  expect(menu()).toHaveAccessibleName('Series shown in Pods: Top 20 of 30 by average');
  expect(drawn(t)).toBe(20);
});

it.each([
  ['bars', { kind: 'bars', shown: 'range' }],
  ['stacked lines', { kind: 'line', shown: 'range', options: { stack: 'normal' } }],
] as const)('a saved range is all on %s, in the head and in its menu', async (_, vis) => {
  const t = await board(vis, answer(30));
  expect(menu()).toHaveAccessibleName('Series shown in Pods: All 30');
  expect(drawn(t)).toBe(30);
  await userEvent.setup().click(menu());
  expect(await screen.findByRole('menuitemradio', { name: 'All' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
});

it('a query’s own top is said by the menu', async () => {
  const rank = { applied: true, op: 'topk', k: 2, grouped: false, by: 'mean' };
  await board({ kind: 'line' }, answer(2, { rank }), 'topk(2, x)');
  expect(menu()).toHaveAccessibleName('Series shown in Pods: Top 2 by mean over the range');
  expect(panelOf('Pods').querySelectorAll('[data-rank-note]')).toHaveLength(1);
});

it('comes with the tools for few series, and isn’t there for one, or for a heatmap', async () => {
  await board({ kind: 'line' }, answer(3));
  expect(menu().closest('[data-head-end]')).toHaveAttribute('data-head-end', 'quiet');
  cleanup();
  await board({ kind: 'line' }, answer(1));
  expect(screen.queryByRole('button', { name: /^Series shown/ })).toBeNull();
  cleanup();
  await board({ kind: 'stateTimeline' }, answer(30));
  expect(screen.queryByRole('button', { name: /^Series shown/ })).toBeNull();
});
