/**
 * unit:legend-field (#888, T22-019): the Legend settings of the panel editor: a table's placement, values and sort,
 * a list's; what a board stores of them; and what is said of a panel that is too narrow.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { LegendField } from './LegendField';

type Vis = DataPanelSpec['vis'];
afterEach(cleanup);

function open(
  first: Vis,
  o: { below?: 'width' | 'height'; readOnly?: boolean; error?: string } = {},
) {
  const seen: Vis[] = [];
  function Host() {
    const [vis, setVis] = useState(first);
    return (
      <LegendField
        vis={vis}
        errorAt={(at) => (at === o.error ? `wrong ${at}` : null)}
        readOnly={o.readOnly ?? false}
        below={o.below ?? null}
        onVis={(next) => {
          seen.push(next);
          setVis(next);
        }}
      />
    );
  }
  render(<Host />);
  const user = userEvent.setup();
  return {
    user,
    last: () => seen.at(-1)?.legend,
    seen,
    choose: async (field: RegExp, option: string) => {
      await user.click(screen.getByRole('button', { name: field }));
      await user.click(await screen.findByRole('option', { name: option }));
    },
  };
}
const box = (name: string): HTMLElement => screen.getByRole('checkbox', { name });

describe('unit:legend-field', () => {
  it('a table: three values, one of them alone, and back to nothing stored', async () => {
    const { user, last, seen } = open({ kind: 'line' });
    const values = screen.getByRole('group', { name: 'Values' });
    expect(
      within(values)
        .getAllByRole('checkbox')
        .map((c) => (c as HTMLInputElement).checked),
    ).toEqual([false, true, true, true]);
    await user.click(box('Mean'));
    expect(last()).toEqual({ mode: 'table', columns: ['max', 'last'] });
    await user.click(box('Max'));
    expect(last()).toEqual({ mode: 'table', columns: ['last'] });
    // The last one stays on, and says why.
    expect(box('Last')).toBeDisabled();
    expect(box('Last')).toHaveAccessibleDescription('A table shows at least one value');
    const before = seen.length;
    await user.click(box('Last'));
    expect(seen).toHaveLength(before);
    await user.click(box('Min'));
    expect(last()).toEqual({ mode: 'table', columns: ['min', 'last'] });
    await user.click(box('Mean'));
    await user.click(box('Max'));
    await user.click(box('Min'));
    expect(last()).toBeUndefined();
    expect(Object.keys(seen.at(-1) ?? {})).toEqual(['kind']);
  });

  it('place and sort, kept from a table to a list and back, gone with Hidden', async () => {
    const { user, last, choose } = open({ kind: 'bars' });
    await user.click(screen.getByRole('radio', { name: 'Right' }));
    expect(last()).toEqual({ mode: 'table', placement: 'right' });
    await choose(/Sort by$/, 'Max');
    expect(last()).toEqual({
      mode: 'table',
      placement: 'right',
      sort: { by: 'max', order: 'desc' },
    });
    await user.click(screen.getByRole('radio', { name: 'Low first' }));
    expect(last()?.sort).toEqual({ by: 'max', order: 'asc' });
    await choose(/Sort by$/, 'Name');
    expect(last()?.sort).toEqual({ by: 'series', order: 'asc' });
    expect(screen.getByRole('radio', { name: 'A to Z' })).toBeChecked();
    await choose(/Legend$/, 'List');
    const kept = { placement: 'right', sort: { by: 'series', order: 'asc' } };
    expect(last()).toEqual({ mode: 'list', ...kept });
    await choose(/Legend$/, 'Table');
    expect(last()).toEqual({ mode: 'table', ...kept });
    await choose(/Sort by$/, 'As answered');
    expect(last()).toEqual({ mode: 'table', placement: 'right' });
    await choose(/Legend$/, 'Hidden');
    expect(last()).toEqual({ mode: 'hidden' });
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('a table has its values again after a look at the list', async () => {
    const { user, last, choose } = open({ kind: 'line' });
    await user.click(box('Mean'));
    await choose(/Legend$/, 'List');
    await choose(/Legend$/, 'Table');
    expect(last()).toEqual({ mode: 'table', columns: ['max', 'last'] });
  });

  it('says that a legend at the right is below in a panel that is too narrow', async () => {
    const { user } = open({ kind: 'line' }, { below: 'width' });
    const note = 'Shown below on the board: beside the chart it needs a wider panel.';
    expect(screen.queryByText(note)).toBeNull();
    await user.click(screen.getByRole('radio', { name: 'Right' }));
    expect(screen.getByText(note)).toBeInTheDocument();
    cleanup();
    open({ kind: 'line', legend: { mode: 'list', placement: 'right' } }, { below: 'width' });
    expect(screen.getByText(note)).toBeInTheDocument();
    cleanup();
    open({ kind: 'line', legend: { mode: 'table', placement: 'right' } }, { below: 'height' });
    expect(
      screen.getByText('Shown below on the board: beside the chart it needs a higher panel.'),
    ).toBeInTheDocument();
    cleanup();
    open({ kind: 'line', legend: { mode: 'table', placement: 'right' } });
    expect(screen.queryByText(note)).toBeNull();
  });

  it('a kind without such a legend is offered none of it', () => {
    open({ kind: 'heatmap' });
    expect(screen.queryByRole('group', { name: 'Values' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Sort by$/ })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('read only, and an error of each setting', () => {
    open(
      { kind: 'line', legend: { mode: 'table', sort: { by: 'max', order: 'desc' } } },
      { readOnly: true },
    );
    for (const c of screen.getAllByRole('checkbox')) expect(c).toBeDisabled();
    for (const r of screen.getAllByRole('radio')) expect(r).toBeDisabled();
    for (const error of ['/placement', '/value', '/columns', '/sort']) {
      cleanup();
      open({ kind: 'line' }, { error });
      expect(screen.getByText(`wrong ${error}`)).toBeInTheDocument();
    }
  });
});
