/** `unit:dialog-body`: what scrolls in a dialog, which the keyboard gets to only when there is something to scroll. */
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DialogBody, ModalDialog } from './Dialog';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function open(contentHeight: number) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(contentHeight);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
  render(
    <ModalDialog title="Long" isOpen scrolls onOpenChange={() => undefined}>
      <DialogBody label="What changes">
        <p>Much</p>
      </DialogBody>
      <button type="button">Go</button>
    </ModalDialog>,
  );
  return within(screen.getByRole('dialog', { name: 'Long' })).getByRole('group', {
    name: 'What changes',
  });
}

describe('unit:dialog-body', () => {
  it('takes the focus when it scrolls, and its buttons stay outside', () => {
    const body = open(900);
    expect(body).toHaveAttribute('tabindex', '0');
    expect(body).toHaveTextContent('Much');
    expect(within(body).queryByRole('button')).toBeNull();
  });

  it('is no stop for the keyboard when all of it is in sight', () => {
    expect(open(300)).not.toHaveAttribute('tabindex');
  });
});
