/**
 * Waits until the focus is inside `find()` (#774). A menu, popover or dialog takes the focus after it
 * is shown, and takes it back a frame after its focused control went; until then a key press goes
 * to the page behind, and Escape closes nothing.
 */
import { waitFor } from '@testing-library/react';
import { expect } from 'vitest';

export async function focusIn(find: () => HTMLElement): Promise<void> {
  await waitFor(() => {
    expect(find().contains(document.activeElement)).toBe(true);
  });
}
