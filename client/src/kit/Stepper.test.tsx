/** The kit stepper (plan #411 §3.2, S1): every keystroke commits at once; arrows step and clamp. */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Stepper } from './Stepper';

function mount() {
  const onCommit = vi.fn();
  render(
    <Stepper
      label="Width"
      value={null}
      placeholder={1.5}
      step={0.5}
      min={0}
      max={10}
      error={null}
      onCommit={onCommit}
    />,
  );
  return {
    onCommit,
    input: screen.getByRole('textbox', { name: 'Width' }),
    user: userEvent.setup(),
  };
}

describe('Stepper (S1)', () => {
  it('ArrowUp from the placeholder steps once, not typing', async () => {
    const { onCommit, input, user } = mount();
    await user.click(input);
    await user.keyboard('{ArrowUp}');
    expect(onCommit).toHaveBeenLastCalledWith(2, { typing: false });
  });

  it('each keystroke commits synchronously: numbers, invalid text and blank', async () => {
    const { onCommit, input, user } = mount();
    await user.type(input, '3');
    expect(onCommit).toHaveBeenLastCalledWith(3, { typing: true });
    await user.type(input, '.');
    expect(onCommit).toHaveBeenLastCalledWith(3, { typing: true });
    await user.type(input, '5');
    expect(onCommit).toHaveBeenLastCalledWith(3.5, { typing: true });
    expect(onCommit).toHaveBeenCalledTimes(3);
    await user.type(input, 'x');
    expect(onCommit).toHaveBeenLastCalledWith('invalid', { typing: true });
    await user.clear(input);
    expect(onCommit).toHaveBeenLastCalledWith(null, { typing: true });
  });

  it('the ± buttons are out of the tab order', () => {
    mount();
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(2);
    for (const b of buttons) expect(b).toHaveAttribute('tabindex', '-1');
  });
});
