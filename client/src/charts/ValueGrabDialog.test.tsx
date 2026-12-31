// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ValueGrabDialog } from './ValueGrabDialog';
import { useValueGrab, type Grab } from './valueGrab';

const G: Grab = {
  title: 'CPU',
  tMs: 0,
  timeZone: 'UTC',
  rows: [{ name: 'a', value: 1.25, shown: '1.25 cores' }],
  lines: [],
};
const Tip = ({ on }: { on: boolean }) => {
  useValueGrab(on ? () => G : null);
  return null;
};
const page = (on: boolean) => (
  <>
    <input aria-label="Query" />
    <Tip on={on} />
    <ValueGrabDialog />
  </>
);
const area = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: 'Values' });

afterEach(cleanup);

describe('unit:value-grab-dialog', () => {
  it('C while a tooltip shows: its values, focused and selected; they stay when it goes', async () => {
    const { rerender } = render(page(true));
    fireEvent.keyDown(document.body, { key: 'c' });
    await screen.findByRole('dialog', { name: 'Values as text' });
    expect(document.activeElement).toBe(area());
    expect(area().value).toContain('a        1.25  1.25 cores');
    expect(area().selectionEnd).toBe(area().value.length);
    rerender(page(false));
    expect(area().value).toContain('1.25 cores');
  });

  it('nothing without a tooltip, for a C that is typed, or for Ctrl+C with text selected', () => {
    const { rerender } = render(page(false));
    fireEvent.keyDown(document.body, { key: 'c' });
    fireEvent.keyDown(document.body, { key: 'c', ctrlKey: true });
    rerender(page(true));
    const query = screen.getByLabelText<HTMLInputElement>('Query');
    fireEvent.keyDown(query, { key: 'c' });
    query.value = 'up';
    query.focus();
    query.select();
    fireEvent.keyDown(query, { key: 'c', ctrlKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('Ctrl+C and ⌘C from a text field in which nothing is selected', async () => {
    for (const mod of ['ctrlKey', 'metaKey']) {
      render(page(true));
      const query = screen.getByLabelText('Query');
      query.focus();
      fireEvent.keyDown(query, { key: 'c', [mod]: true });
      expect(await screen.findByRole('dialog', { name: 'Values as text' })).toBeTruthy();
      cleanup();
    }
  });

  it('Copy writes the format shown; without a clipboard it says how to copy by hand', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce();
    render(page(true));
    fireEvent.keyDown(document.body, { key: 'C' });
    await user.click(await screen.findByRole('radio', { name: 'CSV' }));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByText('Copied')).toBeTruthy();
    expect(write).toHaveBeenLastCalledWith(
      'time,series,value,shown\n1970-01-01T00:00:00.000Z,a,1.25,1.25 cores',
    );
    write.mockRejectedValueOnce(new Error('denied'));
    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByText(/^Press Ctrl\+C/)).toBeTruthy();
  });
});
