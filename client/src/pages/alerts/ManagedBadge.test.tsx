import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { managedLabel } from '../../alerts/managed';
import { ManagedBadge } from './ManagedBadge';

afterEach(() => {
  cleanup();
});

describe('ManagedBadge (#672 §4.3, ALR-103)', () => {
  it('Propose change is keyboard reachable', async () => {
    const label = managedLabel('git:ops');
    expect(label).not.toBeNull();
    if (label === null) return;
    const onClick = vi.fn();
    const onKeyDown = vi.fn();
    const onSubmit = vi.fn((e: { preventDefault: () => void }) => {
      e.preventDefault();
    });
    render(
      <form onSubmit={onSubmit}>
        <button type="button">Before</button>
        {/* The row's handlers: the badge never reaches them. */}
        {/* eslint-disable-next-line jsx-a11y/no-static-element-interactions -- a stand-in for the row */}
        <div onClick={onClick} onKeyDown={onKeyDown}>
          <ManagedBadge label={label} />
        </div>
      </form>,
    );
    const user = userEvent.setup();
    const propose = screen.getByRole('button', { name: 'Propose change' });
    for (let i = 0; i < 5 && document.activeElement !== propose; i++) await user.tab();
    expect(document.activeElement).toBe(propose);
    expect(propose).toHaveAttribute('aria-disabled', 'true');
    expect(propose).not.toHaveAttribute('disabled');
    expect(propose).toHaveAccessibleDescription('Propose change arrives with Git sync');
    expect(screen.getByRole('tooltip')).toBeVisible();
    expect(screen.getByRole('tooltip')).toHaveTextContent('Propose change arrives with Git sync');
    const html = document.body.innerHTML;
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(propose);
    expect(onClick).not.toHaveBeenCalled();
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(document.body.innerHTML).toBe(html);
    expect(screen.getByText(/Managed by Git/)).toBeTruthy();
  });

  it('Terraform has no Propose change', () => {
    const label = managedLabel('terraform');
    expect(label).not.toBeNull();
    if (label === null) return;
    render(<ManagedBadge label={label} />);
    expect(screen.getByText('Managed by Terraform')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Propose change' })).toBeNull();
  });
});
