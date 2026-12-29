/** unit:updated-hint (#423): the line for a page that is older than the server. */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { serverVersion } from '../app/serverVersion';
import { UpdatedHint } from './UpdatedHint';

it('unit:updated-hint: says so with Reload, once the server is another for two minutes', async () => {
  let now = 0;
  const of = serverVersion('old', () => now);
  const onReload = vi.fn();
  render(<UpdatedHint of={of} onReload={onReload} />);
  // The region is there first, so that a screen reader hears its text come.
  const status = screen.getByRole('status');
  const quiet = (): void => {
    expect(status.isConnected).toBe(true);
    expect(status.textContent).toBe('');
    expect(screen.queryByRole('button')).toBeNull();
    expect(status.closest('[class*="banner"]')).toBeNull();
  };
  quiet();
  act(() => {
    of.heard('new');
  });
  quiet();
  act(() => {
    now = 120_000;
    of.heard('new');
  });
  expect(screen.getByRole('status')).toBe(status);
  expect(status.textContent).toBe('PulsusIX was updated.');
  expect(status.closest('[class*="banner"]')).not.toBeNull();
  // It takes no focus, and is one stop.
  expect(document.activeElement).toBe(document.body);
  const user = userEvent.setup();
  await user.tab();
  const button = screen.getByRole('button', { name: 'Reload' });
  expect(document.activeElement).toBe(button);
  expect(status.contains(button)).toBe(false);
  expect(onReload).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  expect(onReload).toHaveBeenCalledTimes(1);
  await user.tab();
  expect(document.activeElement).not.toBe(button);
  // The servers are back at the page's own.
  act(() => {
    of.heard('old');
    now = 240_000;
    of.heard('old');
  });
  quiet();
});
