// unit:query-sheet (SRF-035): the sheet closes by Esc also right after a press that takes the pressed button away.
import { fireEvent, render, screen } from '@testing-library/react';
import { type JSX, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { Sheet } from './Sheet';

function Once(): JSX.Element | null {
  const [isThere, setThere] = useState(true);
  return isThere ? (
    <button
      type="button"
      onClick={() => {
        setThere(false);
      }}
    >
      Only
    </button>
  ) : null;
}

describe('unit:query-sheet', () => {
  it('closes by Esc while nothing in it has the focus, once', () => {
    const onOpenChange = vi.fn();
    const view = (isOpen: boolean) => (
      <Sheet title="Fields" isOpen={isOpen} onOpenChange={onOpenChange}>
        <Once />
      </Sheet>
    );
    const { rerender } = render(view(true));
    const only = screen.getByRole('button', { name: 'Only' });
    only.focus();
    fireEvent.click(only);
    expect(document.body).toHaveFocus();
    fireEvent.keyDown(document.body, { key: 'a' });
    expect(onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onOpenChange.mock.calls).toEqual([[false]]);
    rerender(view(false));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenCalledTimes(1);
  });
});
