/** The keys of the chips in one row, whichever list they are in: arrows go from one to the next, Backspace and Delete take one away. */
import type { KeyboardEvent } from 'react';

const BUTTONS = ':is([data-text-chips], [data-log-chips]) button';

export const chipButtons = (): HTMLButtonElement[] => [
  ...document.querySelectorAll<HTMLButtonElement>(BUTTONS),
];

export function chipKeys(
  e: KeyboardEvent<HTMLUListElement>,
  onRemove: (chip: HTMLLIElement) => void,
  /** Beyond the last one. */
  onLeave: () => void,
): void {
  const buttons = chipButtons();
  const at = buttons.indexOf(e.target as HTMLButtonElement);
  if (e.key === 'ArrowLeft') buttons[at - 1]?.focus();
  else if (e.key === 'ArrowRight') {
    if (at + 1 < buttons.length) buttons[at + 1]?.focus();
    else onLeave();
  } else if (e.key === 'Backspace' || e.key === 'Delete') {
    const chip = buttons[at]?.closest('li');
    if (chip != null) onRemove(chip);
  } else return;
  e.preventDefault();
}
