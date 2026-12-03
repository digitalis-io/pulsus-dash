/**
 * The keyboard script's Style section of the panel editor (#411), in L27 (K8), on b-3's line panel
 * Edge p99 with its variables set, so the preview has a chart. Every other part's drains leave the
 * section's controls to K8 (`DRAIN_OWNED`). Drains of the section alone (`within`) from a fresh
 * editor and from the states that show more controls (bars, Connect below, a right axis); then,
 * scripted, the two selects whose trigger names their value (Scale, Gradient): each option once,
 * each trigger name once.
 */
import { expect, test } from '@playwright/test';
import type { Script } from './keyboardScript.ts';

/** The Scale and Gradient options, in their lists' order. */
const SCALES = ['Linear', 'Log 2', 'Log 10', 'Symlog'] as const;
const GRADIENTS = ['None', 'Opacity', 'Hue', 'Scheme'] as const;

export async function styleSection(s: Script): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  const section = editor.locator('[data-style-section]');
  const listbox = page.getByRole('listbox');
  const open = async (): Promise<void> => {
    await s.goto('/t/demo/board/b-3?var-env=prod&var-region=eu');
    await s.on('button "Edit board"');
    await s.menuItem('button "Panel menu: Edge p99"', 0);
    await expect(editor).toBeVisible();
    await expect(section.getByRole('button', { name: 'Style', exact: true })).toBeVisible();
  };
  /** Selects `key` of a radio group: the arrow keys from its tab stop `from`, then Space. */
  const radio = async (from: RegExp, key: string): Promise<void> => {
    await s.focus(from);
    for (let k = 0; k < 6 && (await h.focusName()) !== key; k++) await press('ArrowRight');
    expect(await h.focusName()).toBe(key);
    await press('Space');
  };
  /** Chooses `option` in a select's list, operating every option on the way from the first. */
  const choose = async (trigger: RegExp, option: string): Promise<void> => {
    await s.on(trigger);
    await expect(listbox).toBeVisible();
    await press('Home');
    for (let k = 0; k < 8 && (await h.focusName()) !== `option "${option}"`; k++) {
      await press('ArrowDown');
    }
    await press('Enter');
    await expect(listbox).toHaveCount(0);
  };
  /** Each option of a select in turn, then its last trigger name (opened and closed). */
  const everyOption = async (label: string, options: readonly string[]): Promise<void> => {
    const trigger = new RegExp(`^button ".+ ${label}"$`);
    for (const o of options) {
      await choose(trigger, o);
      await expect(
        section.getByRole('button', { name: `${o} ${label}`, exact: true }),
      ).toBeVisible();
    }
    await s.on(trigger);
    await expect(listbox).toBeVisible();
    await press('Escape');
    await expect(listbox).toHaveCount(0);
  };
  const drain = (name: string, setup: () => Promise<void>): Promise<void> =>
    s.drain(
      `Style section${name}`,
      async () => {
        await open();
        await setup();
      },
      0,
      undefined,
      section,
    );

  await test.step('L27 Style section', async () => {
    await drain('', () => Promise.resolve());
    // Bars show Bar width and Bar alignment.
    await drain(', bars', async () => {
      await radio(/^radio "(Line|Points)" #2$/, 'radio "Bars" #2');
      await expect(section.getByRole('textbox', { name: 'Bar width' })).toBeVisible();
    });
    // Connect below shows its span.
    await drain(', connect below', async () => {
      await radio(/^radio "(Gaps|Connect|Zero)"$/, 'radio "Connect below"');
      await expect(section.getByRole('textbox', { name: 'Connect below' })).toBeVisible();
    });
    // A right axis shows the Axis choice and Remove right axis.
    await drain(', right axis', async () => {
      await s.on('button "Add right axis"');
      await expect(section.getByRole('button', { name: 'Remove right axis' })).toBeVisible();
    });

    // Scale: each scale, then Symlog's threshold.
    await open();
    await everyOption('Scale', SCALES);
    await s.focus('textbox "Symlog threshold"');
    await press('End');
    // Gradient needs an opacity: each gradient, then Reset Fill takes them both away.
    await s.replaceText('textbox "Fill opacity"', '40');
    await expect(section.getByRole('button', { name: 'None Gradient' })).toBeEnabled();
    await everyOption('Gradient', GRADIENTS);
    await s.on('button "Reset Fill"');
    await expect(section.getByRole('button', { name: 'None Gradient' })).toBeDisabled();
  });
}
