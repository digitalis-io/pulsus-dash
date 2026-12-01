// The panel editor's Rank series by (#543; SRF-079 AC 2): five choices in order; Max writes
// rankBy max, Mean removes the key; hidden for a text without a top-k or a kind that never ranks.
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RankByField } from './RankByField';

afterEach(cleanup);

describe('RankByField', () => {
  it('five options; the keyboard picks Max; Mean removes the key', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const { rerender } = render(
      <RankByField
        kind="line"
        text="topk(10, x)"
        value={undefined}
        readOnly={false}
        onChange={onChange}
      />,
    );
    const trigger = screen.getByRole('button', { name: /Rank series by/ });
    expect(trigger).toHaveTextContent('Mean over the range');
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    const list = await screen.findByRole('listbox');
    expect(
      within(list)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual([
      'Mean over the range',
      'Max over the range',
      'p95 over the range',
      'Last value',
      'Per step (raw PromQL)',
    ]);
    await user.keyboard('{ArrowDown}{Enter}');
    expect(onChange).toHaveBeenLastCalledWith('max');
    rerender(
      <RankByField
        kind="line"
        text="topk(10, x)"
        value="max"
        readOnly={false}
        onChange={onChange}
      />,
    );
    screen.getByRole('button', { name: /Rank series by/ }).focus();
    await user.keyboard('{ArrowDown}');
    await screen.findByRole('listbox');
    await user.keyboard('{Home}{Enter}');
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('hidden without a top-k, or on a kind that never ranks', () => {
    const { container, rerender } = render(
      <RankByField
        kind="line"
        text="rate(x[5m])"
        value="max"
        readOnly={false}
        onChange={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
    rerender(
      <RankByField
        kind="stat"
        text="topk(3, x)"
        value={undefined}
        readOnly={false}
        onChange={vi.fn()}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
