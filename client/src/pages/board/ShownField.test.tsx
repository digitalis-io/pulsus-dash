/** `unit:shown-field` (VIZ-153): what the panel editor writes of how many series a panel shows at first. */
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { ShownField } from './ShownField';

afterEach(cleanup);

const open = (vis: DataPanelSpec['vis']) => {
  const onVis = vi.fn();
  render(<ShownField vis={vis} error={null} readOnly={false} onVis={onVis} />);
  return onVis;
};
const pick = async (was: string, to: string) => {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: new RegExp(`^${was} Series shown`) }));
  await user.click(await screen.findByRole('option', { name: to }));
};

describe('unit:shown-field', () => {
  it('writes the choice, and nothing for all', async () => {
    const onVis = open({ kind: 'line', legendFormat: '{{pod}}' });
    await pick('All', 'Top 20');
    expect(onVis).toHaveBeenLastCalledWith({
      kind: 'line',
      legendFormat: '{{pod}}',
      shown: 'top20',
    });
    cleanup();
    const again = open({ kind: 'line', shown: 'range' });
    await pick('Range', 'All');
    expect(again).toHaveBeenLastCalledWith({ kind: 'line' });
  });

  it('offers a range of lines alone, and nothing for a kind without a choice', async () => {
    const user = userEvent.setup();
    open({ kind: 'line', options: { stack: 'normal' }, shown: 'range' });
    await user.click(screen.getByRole('button', { name: /^All Series shown/ }));
    expect(await screen.findAllByRole('option')).toHaveLength(5);
    cleanup();
    const set = { style: { stack: 'normal' } } as const;
    const overrides = [{ match: { by: 'regex', pattern: 'x' }, set }] as const;
    open({ kind: 'line', fields: { overrides: [...overrides] }, shown: 'range' });
    await user.click(screen.getByRole('button', { name: /^All Series shown/ }));
    expect(await screen.findAllByRole('option')).toHaveLength(5);
    cleanup();
    open({ kind: 'pie' });
    expect(screen.getByText(/A pie that is drawn as one shows all its parts/)).toBeVisible();
    cleanup();
    open({ kind: 'heatmap' });
    expect(screen.queryByRole('button')).toBeNull();
  });
});
