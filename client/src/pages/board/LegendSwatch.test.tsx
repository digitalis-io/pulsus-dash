/**
 * unit:legend-swatch (#888 D4; T28-004, T28 §4.2, VIZ-140, VIZ-067): in Edit mode a series' colour is set from its
 * swatch in the legend, in the table, the list and the chips: one override, seen at once, undone, kept by Escape and
 * brought back by Discard. The row stays one tab stop, and no button is in a button.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec, FieldOverride } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { editorInEdit, frameOf, openBoard, ready, settled, show } from '../../test/boardPanelKit';
import { panel, panelOf } from '../../test/boardTestKit';
import { range, ser } from '../../test/exploreTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver, resizePie } from '../../test/fakeResizeObserver';
import { LegendSwatch } from './LegendSwatch';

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

type Vis = DataPanelSpec['vis'];
const NAMED = { kind: 'line', legendFormat: '{{svc}}' } as const;
const L = range([
  ser(1, { svc: 'checkout' }, [1, 3, 1]),
  ser(2, { svc: 'cart' }, [2, 2, 2]),
  ser(3, { svc: 'cart', pod: '2' }, [1, 1, 0.5]),
]);
const own = (name: string, n: number): FieldOverride => ({
  match: { by: 'name', name },
  set: { colour: { mode: 'fixed', token: `series-${String(n)}` as 'series-1' } },
});

async function open(vis: Vis) {
  const t = openBoard([{ ...panel('p-1', 'Load', 'up'), vis }]);
  t.range.mockResolvedValue(L);
  const real = t.api.saveBoard.bind(t.api);
  const spy = vi.spyOn(t.api, 'saveBoard');
  await ready('Load');
  show('Load');
  // A pie is drawn when its cell has a size.
  if (vis.kind === 'pie') {
    await waitFor(() => {
      expect(panelOf('Load').querySelector('[data-pie-cell]')).not.toBeNull();
    });
    act(() => {
      resizePie(600, 300);
    });
  } else await settled(t, 'Load');
  return { t, spy, real };
}
const swatches = (el: HTMLElement = panelOf('Load')): HTMLElement[] =>
  within(el).queryAllByRole('button', { name: /^Colour of / });
const picker = (name: string) => screen.findByRole('dialog', { name: `Colour of ${name}` });
const coloursDrawn = (t: Awaited<ReturnType<typeof open>>['t']): (number | undefined)[] => {
  const spec = frameOf(t, 'Load')?.last('setSpec')?.[0] as {
    seriesStyle?: Record<string, { colour?: number }>;
  };
  return Object.values(spec.seriesStyle ?? {}).map((s) => s.colour);
};

describe('unit:legend-swatch', () => {
  it.each([
    ['table', { mode: 'table' }],
    ['list', { mode: 'list' }],
  ] as const)('a %s: buttons in Edit mode only, beside the row’s own', async (_n, legend) => {
    const { t } = await open({ ...NAMED, legend });
    expect(swatches()).toHaveLength(0);
    const before = panelOf('Load').querySelectorAll('[data-swatch]').length;
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    await waitFor(() => {
      expect(swatches()).toHaveLength(3);
    });
    expect(panelOf('Load').querySelectorAll('[data-swatch]')).toHaveLength(before);
    expect(panelOf('Load').querySelector('button button')).toBeNull();
    const rows = [...panelOf('Load').querySelectorAll<HTMLElement>('[data-row-button]')];
    expect(rows).toHaveLength(3);
    // One tab stop for a series: the row. The left arrow goes to its colour, the right one back.
    for (const s of swatches()) expect(s).toHaveAttribute('tabindex', '-1');
    rows[0]?.focus();
    expect(rows[0]).toHaveAccessibleDescription('Left arrow: colour');
    await t.user.keyboard('{ArrowLeft}');
    expect(swatches()[0]).toHaveFocus();
    await t.user.keyboard('{ArrowRight}');
    expect(rows[0]).toHaveFocus();
    // The row still isolates its series.
    await t.user.keyboard('{Enter}');
    expect(rows[0]).toHaveAttribute('aria-pressed', 'true');
    await t.user.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(swatches()).toHaveLength(0);
    });
  });

  it('a choice shows at once and is one override; Undo goes back to the start; Escape keeps it', async () => {
    const { t, spy } = await open({ ...NAMED, legend: { mode: 'list' } });
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    const at = await screen.findByRole('button', { name: 'Colour of checkout' });
    await t.user.click(at);
    const d = await picker('checkout');
    const colours = within(d).getAllByRole('radio');
    expect(colours.map((x) => x.getAttribute('aria-label'))).toEqual([
      'Blue',
      'Ochre',
      'Green',
      'Magenta',
      'Teal',
      'Coral',
      'Violet',
      'Olive',
    ]);
    expect(colours.filter((x) => (x as HTMLInputElement).checked)).toHaveLength(0);
    const undo = within(d).getByRole('button', { name: 'Undo' });
    const automatic = within(d).getByRole('button', { name: 'Automatic' });
    expect(undo).toBeDisabled();
    expect(automatic).toBeDisabled();
    await t.user.click(within(d).getByRole('radio', { name: 'Coral' }));
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([5]);
    });
    await t.user.click(within(d).getByRole('radio', { name: 'Olive' }));
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([7]);
    });
    await t.user.click(undo);
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([]);
    });
    expect(
      within(d)
        .getAllByRole('radio')
        .some((x) => (x as HTMLInputElement).checked),
    ).toBe(false);
    // The keyboard: one stop, the arrows choose.
    await t.user.click(within(d).getByRole('radio', { name: 'Teal' }));
    await t.user.keyboard('{ArrowRight}');
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([5]);
    });
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Colour of checkout' })).toBeNull();
    });
    expect(coloursDrawn(t)).toEqual([5]);
    await waitFor(() => {
      expect(at).toHaveFocus();
    });
    await t.user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(spy.mock.calls[0]?.[3].panels[0]?.vis).toEqual({
      ...NAMED,
      legend: { mode: 'list' },
      fields: { overrides: [own('checkout', 6)] },
    });
  });

  it('the open picker, its Undo and the focus survive a save', async () => {
    const { t, spy, real } = await open({ ...NAMED, legend: { mode: 'list' } });
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    await t.user.click(await screen.findByRole('button', { name: 'Colour of checkout' }));
    const d = await picker('checkout');
    await t.user.click(within(d).getByRole('radio', { name: 'Coral' }));
    expect(within(d).getByRole('radio', { name: 'Coral' })).toHaveFocus();
    let answer = (): void => undefined;
    spy.mockImplementationOnce(async (...a) => {
      await new Promise<void>((r) => {
        answer = r;
      });
      return real(...a);
    });
    await t.user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    // While it is on its way nothing changes, and nothing goes away.
    expect(d).toBeInTheDocument();
    expect(within(d).getByRole('radio', { name: 'Coral' })).toHaveFocus();
    await t.user.click(within(d).getByRole('radio', { name: 'Olive' }));
    expect(coloursDrawn(t)).toEqual([5]);
    answer();
    await screen.findByText('Saved', { exact: false, ignore: false }).catch(() => null);
    expect(d).toBeInTheDocument();
    await waitFor(() => {
      expect(within(d).getByRole('button', { name: 'Undo' })).toBeEnabled();
    });
    await t.user.click(within(d).getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([]);
    });
  });

  it('says when it closes: the legend may take its order again; busy, it opens nothing', async () => {
    const user = userEvent.setup();
    const onClosed = vi.fn();
    const series = {
      key: 'k',
      shownName: 'a',
      labelText: 'a',
      labels: {},
      type: 'number',
      source: { ref: 'A', rateApplied: false },
    } as const;
    const at = (busy: boolean) => (
      <LegendSwatch
        name="a"
        panel={{ ...panel('p-1', 'Load', 'up'), vis: NAMED }}
        series={series}
        all={[series]}
        onColour={() => () => undefined}
        busy={busy}
        onClosed={onClosed}
      />
    );
    const { rerender } = render(at(true));
    const button = screen.getByRole('button', { name: 'Colour of a' });
    await user.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'false');
    rerender(at(false));
    await user.click(button);
    await picker('a');
    expect(onClosed).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(onClosed).toHaveBeenCalledTimes(1);
  });

  it('Automatic takes the colour away; Discard brings back what the board had', async () => {
    const vis: Vis = {
      ...NAMED,
      legend: { mode: 'list' },
      fields: { overrides: [own('checkout', 4)] },
    };
    const { t } = await open(vis);
    // The series that would be magenta as well gives way to it, until it goes.
    expect(coloursDrawn(t)).toEqual([3, 4]);
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    await t.user.click(await screen.findByRole('button', { name: 'Colour of checkout' }));
    const d = await picker('checkout');
    expect(within(d).getByRole('radio', { name: 'Magenta' })).toBeChecked();
    await t.user.click(within(d).getByRole('button', { name: 'Automatic' }));
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([]);
    });
    await t.user.keyboard('{Escape}');
    await t.user.click(await screen.findByRole('button', { name: 'Discard' }));
    const ask = screen.queryByRole('dialog', { name: 'Discard unsaved changes?' });
    if (ask !== null)
      await t.user.click(within(ask).getByRole('button', { name: 'Discard changes' }));
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([3, 4]);
    });
  });

  it('a colour that a pattern gives is shown, and is not its own to take away', async () => {
    const pattern: FieldOverride = {
      match: { by: 'regex', pattern: 'ch.*' },
      set: { colour: { mode: 'fixed', token: 'series-3' } },
    };
    const { t } = await open({
      ...NAMED,
      legend: { mode: 'list' },
      fields: { overrides: [pattern] },
    });
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    await t.user.click(await screen.findByRole('button', { name: 'Colour of checkout' }));
    const d = await picker('checkout');
    expect(within(d).getByRole('radio', { name: 'Green' })).toBeChecked();
    const automatic = within(d).getByRole('button', { name: 'Automatic' });
    expect(automatic).toBeDisabled();
    // Its own goes before the pattern's.
    await t.user.click(within(d).getByRole('radio', { name: 'Blue' }));
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([0]);
    });
    await t.user.click(automatic);
    await waitFor(() => {
      expect(coloursDrawn(t)).toEqual([2, 4]);
    });
  });

  it('a pie’s legend: a slice’s colour from its swatch, beside its entry (#883)', async () => {
    // The other slices keep their names' settings: the matchers read them before any display name.
    const renamed: FieldOverride = {
      match: { by: 'regex', pattern: 'cart.*' },
      set: { displayName: 'Basket' },
    };
    const { t, spy } = await open({
      kind: 'pie',
      legendFormat: '{{svc}}',
      fields: { overrides: [renamed] },
    });
    const entries = () => [
      ...panelOf('Load').querySelectorAll<HTMLElement>('[data-pie-legend] [data-row-button]'),
    ];
    await waitFor(() => {
      expect(entries().length).toBeGreaterThan(1);
    });
    expect(swatches()).toHaveLength(0);
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    await waitFor(() => {
      expect(swatches()).toHaveLength(entries().length);
    });
    expect(panelOf('Load').querySelector('button button')).toBeNull();
    const row = entries().find((e) => e.textContent.includes('checkout'));
    row?.focus();
    expect(row).toHaveAccessibleDescription('Left arrow: colour');
    await t.user.keyboard('{ArrowLeft}');
    expect(screen.getByRole('button', { name: 'Colour of checkout' })).toHaveFocus();
    await t.user.keyboard('{Enter}');
    const d = await picker('checkout');
    await t.user.click(within(d).getByRole('radio', { name: 'Coral' }));
    await waitFor(() => {
      expect(within(d).getByText('Coral')).toBeInTheDocument();
    });
    await t.user.keyboard('{Escape}');
    await t.user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    expect(spy.mock.calls[0]?.[3].panels[0]?.vis.fields).toEqual({
      overrides: [renamed, own('checkout', 6)],
    });
  });

  it('two series of one name: each by its labels', async () => {
    const { t, spy } = await open({ ...NAMED, legend: { mode: 'list' } });
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    const [first] = await screen.findAllByRole('button', { name: 'Colour of cart' });
    if (first === undefined) throw new Error('no swatch');
    await t.user.click(first);
    await t.user.click(within(await picker('cart')).getByRole('radio', { name: 'Olive' }));
    await t.user.keyboard('{Escape}{Control>}s{/Control}');
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    const vis = spy.mock.calls[0]?.[3].panels[0]?.vis as Vis;
    expect(vis.fields?.overrides?.map((o) => o.match)).toEqual([
      { by: 'name', name: '{svc="cart"}' },
    ]);
  });

  it('no room for one more override: it says so and stores nothing', async () => {
    const overrides = Array.from({ length: 32 }, (_, i) => own(`s${String(i)}`, 1));
    const { t } = await open({ ...NAMED, legend: { mode: 'list' }, fields: { overrides } });
    await t.user.click(screen.getByRole('button', { name: 'Edit board' }));
    await t.user.click(await screen.findByRole('button', { name: 'Colour of checkout' }));
    const d = await picker('checkout');
    expect(within(d).getByRole('alert')).toHaveTextContent('32 overrides already');
    expect(within(d).queryAllByRole('radio')).toHaveLength(0);
  });

  it('in the editor’s preview it is a card of the Overrides section', async () => {
    const { t } = await open({ ...NAMED, legend: { mode: 'list' } });
    const d = await editorInEdit(t, 'Load');
    const preview = d.querySelector<HTMLElement>('[data-panel-preview]');
    if (preview === null) throw new Error('no preview');
    await waitFor(() => {
      expect(swatches(preview)).toHaveLength(3);
    });
    await t.user.click(within(preview).getByRole('button', { name: 'Colour of checkout' }));
    const p = await picker('checkout');
    await t.user.click(within(p).getByRole('radio', { name: 'Violet' }));
    await t.user.keyboard('{Escape}');
    const card = await within(d).findByRole('group', { name: 'Override 1: checkout' });
    expect(within(card).getByRole('radio', { name: 'Violet' })).toBeChecked();
    // Its rail shows the colour its series now has.
    expect(card).toHaveAttribute('data-hue', '7');
  });
});
