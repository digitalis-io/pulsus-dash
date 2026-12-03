/** The kit slider (plan #411 §3.2, S2): Auto when unset; arrows ± step, PageUp ± 10. */
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Slider } from './Slider';

describe('Slider (S2)', () => {
  it('null reads Auto; ArrowRight writes 1', async () => {
    const onChange = vi.fn();
    render(
      <Slider label="Fill opacity" value={null} min={0} max={100} step={1} onChange={onChange} />,
    );
    const s = screen.getByRole('slider', { name: 'Fill opacity' });
    expect(s).toHaveAttribute('aria-valuetext', 'Auto');
    const user = userEvent.setup();
    await user.click(s);
    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith(1);
  });

  it('PageUp adds 10', async () => {
    const onChange = vi.fn();
    render(
      <Slider label="Fill opacity" value={40} min={0} max={100} step={1} onChange={onChange} />,
    );
    const s = screen.getByRole('slider', { name: 'Fill opacity' });
    const user = userEvent.setup();
    s.focus();
    await user.keyboard('{PageUp}');
    expect(onChange).toHaveBeenLastCalledWith(50);
  });
});
