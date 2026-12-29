/**
 * The keyboard script's Variables dialog (#300), in L30 (K5): scripted, not drained. The dialog
 * edits a copy of the board's variables, so a drain's replay from a fresh page cannot reach its
 * form: this operates every control once, from Add variable, through each kind, each list's
 * options, the choice checkboxes, Duplicate, the moves and Delete, then Done. K7 only opens and
 * closes it; K2 and K5 skip its toolbar button in their drains (`DRAIN_SKIP`).
 */
import { expect } from '@playwright/test';
import type { Script } from './keyboardScript.ts';

export async function variablesEditor(s: Script, url: string): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  const dialog = page.getByRole('dialog', { name: 'Board variables' });
  const listbox = page.getByRole('listbox');
  /**
   * Opens a select's list and chooses the option `steps` below the first; every option on the way
   * is operated (Home and each ArrowDown operate the focused option, Enter chooses).
   */
  const pick = async (trigger: string, steps: number): Promise<void> => {
    await s.on(trigger);
    await expect(listbox).toBeVisible();
    await press('Home');
    for (let k = 0; k < steps; k++) await press('ArrowDown');
    await press('Enter');
    await expect(listbox).toHaveCount(0);
  };
  const end = async (box: string): Promise<void> => {
    await s.focus(box);
    await press('End');
  };

  await s.goto(url);
  await s.on('button "Edit board"');
  await s.on('button "Variables"');
  await expect(dialog).toBeVisible();
  await s.on('button "Add variable"');
  await s.on('button "var1 $var1"');
  for (const box of ['Name', 'Label', 'Values query', 'Default']) await end(`textbox "${box}"`);
  // A query variable's lists, each option once, and back.
  await pick('button "Query Kind"', 0);
  await pick('button "PromQL Query language"', 1);
  await pick('button "LogQL Query language"', 0);
  await pick('button "As listed Sort"', 4);
  await pick('button "9 to 0 Sort"', 0);
  await pick('button "On load Refresh"', 1);
  await pick('button "On time change Refresh"', 0);
  // The choice keys: All brings what it means, the All value and Default to All.
  await s.on('checkbox "Several values"', 'Space');
  await s.on('checkbox "Include All"', 'Space');
  await pick('button "Any value All means"', 1);
  await pick('button "The values in the list All means"', 0);
  await end('textbox "All value"');
  await s.on('checkbox "Default to All"', 'Space');
  // A custom variable's values, a constant's value, then a query variable again.
  await pick('button "Query Kind"', 1);
  await end('textbox "Values"');
  await pick('button "Custom Kind"', 2);
  await end('textbox "Value"');
  // A text variable's default, and whether it is a regular expression.
  await pick('button "Constant Kind"', 3);
  await end('textbox "Default"');
  await s.on('checkbox "The text is a regular expression"', 'Space');
  await pick('button "Text Kind"', 0);
  // A copy, its row, both moves, and Delete (the copy goes; var1 stays selected).
  await s.on('button "Duplicate"');
  await expect(dialog.getByRole('button', { name: 'var1_copy $var1_copy' })).toBeVisible();
  await s.on('button "var1_copy $var1_copy"');
  await s.on('button "Move up"');
  await s.on('button "Move down"');
  await s.on('button "Delete"');
  await expect(dialog.getByRole('button', { name: 'var1_copy $var1_copy' })).toHaveCount(0);
  await s.on('button "Done"');
  await expect(dialog).toBeHidden();
}
