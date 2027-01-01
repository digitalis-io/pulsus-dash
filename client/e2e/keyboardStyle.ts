/**
 * The keyboard script's Style section of the panel editor (#411), in L27 (K8), on b-3's line panel
 * Edge p99 with its variables set, so the preview has a chart. Every other part's drains leave the
 * section's controls to K8 (`DRAIN_OWNED`). Drains of the section alone (`within`) from a fresh
 * editor and from the states that show more controls (bars, Connect below, a right axis); then,
 * scripted, the two selects whose trigger names their value (Scale, Gradient): each option once,
 * each trigger name once; and the Tooltip group's Mode and Sort (#583, T27-016): each option by the
 * arrow keys and Space. Then the Overrides section (#565, T28 §4.2) in the same way: drained empty,
 * and with an override of every property; its matchers and its card's menu are scripted. The Mappings section (#423)
 * between them: a row by its keys, every colour, the row's menu, Undo, the no-value text and the values of now.
 */
import { expect, test } from '@playwright/test';
import type { Script } from './keyboardScript.ts';

/** The Scale and Gradient options, in their lists' order. */
const SCALES = ['Linear', 'Log 2', 'Log 10', 'Symlog'] as const;
const GRADIENTS = ['None', 'Opacity', 'Hue', 'Scheme'] as const;
/** The Tooltip group's Mode and Sort options (#583), in their groups' order. */
const MODES = ['Single', 'All', 'Hidden'] as const;
const SORTS = ['None', 'Ascending', 'Descending'] as const;
/** An override's properties on a line, and the types its matcher offers, in their menus' order. */
const PROPERTIES = ['Unit', 'Decimals', 'Min', 'Max', 'No value', 'Display name', 'Axis'] as const;
const TYPES = ['Number', 'Text', 'Time'] as const;

export async function styleSection(s: Script): Promise<void> {
  const { page, h } = s;
  const { press } = h;
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  const section = editor.locator('[data-style-section]');
  const overrides = editor.locator('[data-overrides-section]');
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
  const choose = async (trigger: RegExp | string, option: string): Promise<void> => {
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
  /**
   * Each option of the radio group `group` in turn: from its tab stop (`stop`), the arrow keys to
   * the option, then Space; the option is then the checked one.
   */
  const everyRadio = async (group: string, stop: RegExp, options: readonly string[]) => {
    const radios = section.getByRole('radiogroup', { name: group, exact: true });
    const isInside = () => radios.evaluate((e) => e.contains(document.activeElement));
    for (const o of options) {
      await s.focus(stop);
      // Another group of the editor can have an option of the same name.
      for (let k = 0; k < 4 && !(await isInside()); k++) {
        await press('Tab');
        await s.focus(stop);
      }
      const want = new RegExp(`^radio "${o}"( #\\d+)?$`);
      for (const key of ['ArrowRight', 'ArrowLeft'] as const) {
        for (let k = 0; k < 3 && !want.test(await h.focusName()); k++) await press(key);
      }
      expect(await h.focusName()).toMatch(want);
      await press('Space');
      await expect(radios.getByRole('radio', { name: o, exact: true })).toBeChecked();
    }
  };
  const drain = (name: string, setup: () => Promise<void>, within = section): Promise<void> =>
    s.drain(
      `${within === section ? 'Style' : 'Overrides'} section${name}`,
      async () => {
        await open();
        await setup();
      },
      0,
      undefined,
      within,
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
    // Tooltip (#583): each Mode, then each Sort.
    await everyRadio('Mode', /^radio "(Single|All|Hidden)"( #\d+)?$/, MODES);
    await everyRadio('Sort', /^radio "(None|Ascending|Descending)"( #\d+)?$/, SORTS);
  });
  /** The caret keys of When and Show in the rows `n` of the editor, counted over both sections. */
  const fieldsOf = async (...n: readonly number[]): Promise<void> => {
    for (const k of n) {
      for (const field of ['When', 'Show']) {
        await s.focus(`textbox "${field}" #${String(k)}`);
        await press('End');
      }
    }
  };
  await test.step('L27 Mappings section', async () => {
    const mappings = editor.locator('[data-mappings-section]');
    const row = (n: number) => mappings.getByRole('group').nth(n - 1);
    await open();
    await expect(mappings).toBeVisible();
    for (let k = 0; k < 2; k++) await s.on('button "Mappings"');
    await s.on('button "Up / down: 1 shows UP, 0 shows DOWN"');
    await expect(row(1)).toHaveAccessibleName('Mapping 1, 1 shows UP, OK');
    await expect(row(1).getByRole('textbox', { name: 'Show' })).toBeFocused();
    await open();
    await s.replaceText('textbox "When"', '0');
    await s.replaceText('textbox "Show"', 'DOWN');
    // Every colour by the arrow keys, round to the first.
    await s.focus('radio "No colour"');
    for (let k = 0; k < 11; k++) await press('ArrowRight');
    expect(await h.focusName()).toBe('radio "No colour"');
    await press('ArrowRight');
    await expect(row(1)).toHaveAccessibleName('Mapping 1, 0 shows DOWN, Failing');
    // Enter goes on to the row that waits.
    await press('Enter');
    expect(await h.focusName()).toBe('textbox "When" #2');
    await s.menuItem('button "Mapping 1 menu"', 'Duplicate');
    await expect(row(2)).toHaveAccessibleName('Mapping 2, 0 shows DOWN, Failing');
    // The second row's colours, and the fields of it and of the row that waits.
    await s.focus('radio "Failing" #2');
    for (let k = 0; k < 11; k++) await press('ArrowRight');
    expect(await h.focusName()).toBe('radio "Failing" #2');
    await fieldsOf(2, 3);
    await s.menuItem('button "Mapping 2 menu"', 'Move up');
    await s.menuItem('button "Mapping 1 menu"', 'Move down');
    await s.menuItem('button "Mapping 2 menu"', 'Remove');
    await s.on('button "Undo"');
    await expect(mappings.getByRole('button', { name: 'Mapping 2 menu' })).toBeFocused();
    await s.menuItem('button "Mapping 1 menu"', 'Remove');
    await s.on('button "Undo"');
    await s.replaceText('textbox "No value shows as"', 'none');
    // The values of now, on a kind that has a few: K2's drain of the visualisations meets them.
    await open();
    await choose('button "Line Visualisation"', 'Stat');
    const chips = mappings.getByRole('button', { name: /: add a mapping$/ });
    await expect(chips.first()).toBeVisible();
    for (const chip of await chips.all()) {
      const name = (await chip.getAttribute('aria-label')) ?? '';
      await s.on(`button "${name}"`, 'Enter', { back: true });
      await expect(row(1).getByRole('textbox', { name: 'Show' })).toBeFocused();
      await expect(row(1).getByRole('textbox', { name: 'When' })).toHaveValue(
        name.replace(/, .*/, ''),
      );
    }
  });
  await test.step('L27 Overrides section', async () => {
    const card = overrides.getByRole('group', { name: /^Override 1\b/ });
    const add = async (): Promise<void> => {
      await s.on('button "Add override"');
      await expect(card.getByRole('combobox', { name: 'Name' })).toBeFocused();
      await press('Escape');
    };
    /** Opens the focused trigger's list or menu, and closes it. */
    const openAndClose = async (): Promise<void> => {
      await press('Enter');
      await expect(page.getByRole('listbox').or(page.getByRole('menu'))).toBeVisible();
      await press('Escape');
    };
    // Every property once: each leaves the menu as it is added, and takes the focus.
    await open();
    await add();
    for (const name of PROPERTIES) {
      await s.menuItem('button "Add property"', name);
      await expect(page.getByRole('menu')).toHaveCount(0);
      await expect(card.getByRole('button', { name: `Remove ${name}` })).toBeVisible();
    }
    // The mappings of a card, below those of the section, and gone again.
    await s.menuItem('button "Add property"', 'Mappings');
    await expect(card.getByRole('textbox', { name: 'When' })).toBeFocused();
    await s.on('button "Up / down: 1 shows UP, 0 shows DOWN" #2');
    await fieldsOf(4);
    await s.on('button "Remove Mappings"');
    await expect(card.getByRole('button', { name: 'Add property' })).toBeFocused();
    // Each name and each unit once, scripted: drained, each would replay the whole card.
    const match = card.getByRole('combobox', { name: 'Name' });
    for (let k = 0, names = 1; k < names; k++) {
      await s.focus('combobox "Name"');
      await press('ControlOrMeta+A');
      await press('Backspace');
      await expect(listbox).toBeVisible();
      names = await listbox.getByRole('option').count();
      for (let i = 0; i <= k; i++) await press('ArrowDown');
      await press('Enter');
      await expect(listbox).toHaveCount(0);
      await expect(match).not.toHaveValue('');
    }
    // The units on no series, so that the legend's names do not change with each.
    await s.replaceText('combobox "Name"', 'none');
    const unit = /^button "(?!Remove).+ Unit"( #\d+)?$/;
    const unitButton = card.getByRole('button', { name: /^(?!Remove).*Unit$/ });
    const toUnit = async (): Promise<void> => {
      await s.focus('button "Remove Unit"');
      // A custom unit's suffix is between them.
      await press('Shift+Tab');
      if ((await h.focusName()).startsWith('textbox')) await press('Shift+Tab');
      await expect(unitButton).toBeFocused();
      expect(await h.focusName()).toMatch(unit);
    };
    for (let k = 0, units = 1; k < units; k++) {
      await toUnit();
      await press('Enter');
      await expect(listbox).toBeVisible();
      units = await listbox.getByRole('option').count();
      await press('Home');
      for (let i = 0; i < k; i++) await press('ArrowDown');
      const custom = (await h.focusName()).startsWith('option "Custom');
      await press('Enter');
      await expect(listbox).toHaveCount(0);
      if (custom) {
        await s.focus('textbox "Suffix"');
        await press('End');
      }
    }
    await toUnit();
    await openAndClose();
    // The card's menu: a second card, moved, copied, removed and back.
    await open();
    await add();
    await s.menuItem('button "Override 1 menu"', 'Duplicate');
    await press('Escape');
    await press('End');
    for (const second of ['button "Name Series with" #2', 'button "Add property" #2']) {
      await s.focus(second);
      await openAndClose();
    }
    await s.menuItem('button "Override 2 menu"', 'Move up');
    await s.menuItem('button "Override 1 menu"', 'Move down');
    await s.menuItem('button "Override 2 menu"', 'Remove');
    await s.on('button "Undo"');
    await expect(overrides.getByRole('button', { name: 'Override 2 menu' })).toBeFocused();
    await s.menuItem('button "Override 2 menu"', 'Remove');
    await s.menuItem('button "Override 1 menu"', 'Remove');
    await s.on('button "Undo"');
    // Each kind of matcher, and each type.
    for (const by of ['Type', 'Query', 'Name', 'Regex']) {
      await choose(/^button "(Name|Regex|Type|Query) Series with"$/, by);
      if (by === 'Type') for (const type of TYPES) await choose(/^button ".+ Type"$/, type);
      if (by === 'Query') await choose(/^button ".+ Query"$/, 'A');
      if (by === 'Type' || by === 'Query') {
        await s.focus(new RegExp(`^button ".+ ${by}"$`));
        await openAndClose();
      }
      if (by === 'Regex') await s.replaceText('textbox "Regex"', '.*');
    }
    await s.focus('button "Regex Series with"');
    await openAndClose();
    // A series on the right axis draws it, and the Axes group's button then edits it.
    await s.menuItem('button "Add property"', 'Axis');
    await s.focus('radio "Left"');
    await press('ArrowRight');
    await press('Space');
    await s.on('button "Edit right axis"', 'Enter', { back: true });
    // The Axes group's own Left and Right come first now: the override's are the second ones.
    await s.focus('radio "Right" #2');
    await press('Space');
    await press('ArrowLeft');
    expect(await h.focusName()).toBe('radio "Left" #2');
    await press('Space');
    // What is left, now that no list costs a replay per option.
    await drain('', () => Promise.resolve(), overrides);
    await drain(
      ', a card',
      async () => {
        await add();
        for (const name of PROPERTIES) await s.menuItem('button "Add property"', name);
      },
      overrides,
    );
  });
}
