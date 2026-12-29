/**
 * The panel editor's Overrides section (#565 part A; T28 §4.2, VIZ-140, VIZ-144): cards are drafts
 * until they set something, a property stores nothing until it has a value, invalid values are shown
 * and not applied, the chip counts the preview's fields, and focus after every action has a place.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { FieldMatcher } from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import { info, mountFields, type Vis } from '../../test/fieldsSectionKit';
import { propName } from './FieldControls';

const LINE: Vis = { kind: 'line' };
const over = (...names: string[]): Vis => ({
  kind: 'line',
  fields: {
    overrides: names.map((name, i) => ({ match: { by: 'name', name }, set: { decimals: i } })),
  },
});
const names = (v: Vis['fields']): (string | undefined)[] =>
  (v?.overrides ?? []).map((o) => o.match.name);

describe('Overrides section (#565)', () => {
  it('a draft card is not applied, nor is a property without a value', async () => {
    const m = mountFields(LINE);
    await m.add();
    const card = m.card(1);
    // The first series that no override names.
    const name = within(card).getByRole('combobox', { name: 'Name' });
    expect(name).toHaveValue('rx0');
    await waitFor(() => {
      expect(name).toHaveFocus();
    });
    expect(card).toHaveTextContent('Not saved yet');
    for (const p of ['Max', 'Display name', 'Unit', 'Axis', 'Decimals']) await m.property(1, p);
    expect(m.calls).toEqual([]);
    expect(within(card).getByRole('textbox', { name: 'Max' })).toHaveValue('');
    for (const r of within(card).getAllByRole('radio')) expect(r).not.toBeChecked();
    const decimals = within(card).getByRole('textbox', { name: 'Decimals' });
    await waitFor(() => {
      expect(decimals).toHaveFocus();
    });
    await m.user.type(decimals, '2');
    expect(m.calls).toHaveLength(1);
    expect(m.last()).toEqual({
      overrides: [{ match: { by: 'name', name: 'rx0' }, set: { decimals: 2 } }],
    });
    expect(card).not.toHaveTextContent('Not saved yet');
  });

  it('every property stores its value', async () => {
    const m = mountFields(LINE);
    await m.add();
    const card = m.card(1);
    await m.property(1, 'Unit');
    await m.choose(card, /^(?!Remove).*Unit$/, /^Bits \(SI\)/);
    await m.property(1, 'Axis');
    await m.user.click(within(card).getByRole('radio', { name: 'Right' }));
    await m.property(1, 'Min');
    await m.user.type(within(card).getByRole('textbox', { name: 'Min' }), '-1');
    await m.property(1, 'Max');
    await m.user.type(within(card).getByRole('textbox', { name: 'Max' }), '1e3');
    await m.property(1, 'No value');
    await m.user.type(within(card).getByRole('textbox', { name: 'No value' }), 'n/a');
    await m.property(1, 'Display name');
    await m.user.type(within(card).getByRole('textbox', { name: 'Display name' }), 'In');
    expect(m.last()?.overrides?.[0]?.set).toEqual({
      unit: { id: 'bits' },
      axisPlacement: 'right',
      min: -1,
      max: 1000,
      noValue: 'n/a',
      displayName: 'In',
    });
  });

  it('a custom unit waits for its suffix', async () => {
    const m = mountFields(LINE);
    await m.add();
    await m.property(1, 'Unit');
    await m.choose(m.card(1), /^(?!Remove).*Unit$/, /^Custom/);
    expect(m.calls).toEqual([]);
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Suffix' }), 'req');
    expect(m.last()?.overrides?.[0]?.set).toEqual({ unit: { id: 'custom', suffix: 'req' } });
  });

  it('the chip counts the preview’s fields', async () => {
    const m = mountFields(LINE);
    await m.add();
    expect(m.card(1)).toHaveTextContent('matches 1');
    await m.choose(m.card(1), /Series with$/, /^Regex$/);
    const pattern = within(m.card(1)).getByRole('textbox', { name: 'Regex' });
    expect(pattern).toHaveValue('rx0');
    await m.user.clear(pattern);
    await m.user.type(pattern, '^rx.*');
    expect(m.card(1)).toHaveTextContent('matches 2');
    await m.user.clear(pattern);
    await m.user.type(pattern, '^zz$');
    expect(m.card(1)).toHaveTextContent('matches 0 series');
    expect(m.calls).toEqual([]);
  });

  it('before a result the chip says nothing', async () => {
    const m = mountFields(LINE, { fields: null });
    await m.add();
    expect(m.card(1)).not.toHaveTextContent('matches');
  });

  it('an invalid matcher is not applied, and the card says what it keeps', async () => {
    const m = mountFields(over('rx0'));
    await m.choose(m.card(1), /Series with$/, /^Regex$/);
    const n = m.calls.length;
    const pattern = within(m.card(1)).getByRole('textbox', { name: 'Regex' });
    await m.user.clear(pattern);
    await m.user.type(pattern, '(?=a)');
    expect(screen.getByText(fieldMessage('board.fields.regex.invalid'))).toBeInTheDocument();
    expect(m.card(1)).toHaveTextContent('Still applies to rx0');
    expect(m.calls).toHaveLength(n);
    // Type chooses nothing by itself.
    await m.choose(m.card(1), /Series with$/, /^Type$/);
    expect(m.calls).toHaveLength(n);
    await m.choose(m.card(1), /Type$/, /^Number$/);
    expect(m.last()?.overrides?.[0]?.match).toEqual({ by: 'type', type: 'number' });
  });

  it('an invalid value is not applied', async () => {
    const m = mountFields({
      kind: 'line',
      fields: { overrides: [{ match: { by: 'name', name: 'rx0' }, set: { max: 10 } }] },
    });
    await m.property(1, 'Min');
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Min' }), '20');
    expect(m.last()?.overrides?.[0]?.set).toEqual({ max: 10, min: 2 });
    expect(screen.getByText('Min must be below Max.')).toBeInTheDocument();
  });

  it('a stored boolean matcher is shown and kept', async () => {
    const m = mountFields({
      kind: 'line',
      fields: { overrides: [{ match: { by: 'type', type: 'boolean' }, set: { decimals: 1 } }] },
    });
    const card = m.card(1);
    expect(within(card).getByRole('button', { name: /^Boolean .*Type$/ })).toBeInTheDocument();
    const decimals = within(card).getByRole('textbox', { name: 'Decimals' });
    await m.user.clear(decimals);
    await m.user.type(decimals, '3');
    expect(m.last()?.overrides).toEqual([
      { match: { by: 'type', type: 'boolean' }, set: { decimals: 3 } },
    ]);
    // A new card does not offer it.
    await m.add();
    await m.choose(m.card(2), /Series with$/, /^Type$/);
    await m.user.click(within(m.card(2)).getByRole('button', { name: /Type$/ }));
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([
      'Number',
      'Text',
      'Time',
    ]);
  });

  it('Move keeps the focus on the card’s menu, Duplicate and Add go to the new card', async () => {
    const m = mountFields(over('rx0', 'rx1', 'tx0'));
    await m.menu(1, 'Move down');
    expect(names(m.last())).toEqual(['rx1', 'rx0', 'tx0']);
    await waitFor(() => {
      expect(within(m.card(2)).getByRole('button', { name: 'Override 2 menu' })).toHaveFocus();
    });
    expect(within(m.card(2)).getByRole('combobox', { name: 'Name' })).toHaveValue('rx0');
    await waitFor(() => {
      expect(screen.getByText('Override moved to 2 of 3')).toBeInTheDocument();
    });
    await m.menu(2, 'Duplicate');
    expect(names(m.last())).toEqual(['rx1', 'rx0', 'rx0', 'tx0']);
    await waitFor(() => {
      expect(within(m.card(3)).getByRole('combobox', { name: 'Name' })).toHaveFocus();
    });
  });

  it('Remove can be undone, a draft too', async () => {
    const m = mountFields(over('rx0', 'rx1'));
    await m.menu(1, 'Remove');
    expect(names(m.last())).toEqual(['rx1']);
    const undo = screen.getByRole('button', { name: 'Undo' });
    await waitFor(() => {
      expect(undo).toHaveFocus();
    });
    expect(screen.getByText('Removed the override of rx0')).toBeInTheDocument();
    await m.user.click(undo);
    expect(m.last()).toEqual(over('rx0', 'rx1').fields);
    await waitFor(() => {
      expect(within(m.card(1)).getByRole('button', { name: 'Override 1 menu' })).toHaveFocus();
    });
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    await m.add();
    const n = m.calls.length;
    await m.menu(3, 'Remove');
    expect(m.cards()).toHaveLength(2);
    await m.user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(m.cards()).toHaveLength(3);
    expect(m.calls).toHaveLength(n);
  });

  it('removing the last property makes the card a draft again, and says so', async () => {
    const m = mountFields(over('rx0'));
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'Remove Decimals' }));
    expect(m.calls.at(-1)).toEqual({ kind: 'line' });
    expect(m.card(1)).toHaveTextContent('Not saved yet');
    await waitFor(() => {
      expect(within(m.card(1)).getByRole('button', { name: 'Add property' })).toHaveFocus();
    });
  });

  it('a menu that is opened right after a property was added stays open', async () => {
    const m = mountFields(over('rx0'));
    // The focus of the new property waits for this.
    const frames: FrameRequestCallback[] = [];
    const held = vi
      .spyOn(window, 'requestAnimationFrame')
      .mockImplementation((f) => frames.push(f));
    const press = async () =>
      m.user.click(within(m.card(1)).getByRole('button', { name: 'Add property' }));
    await press();
    await m.user.click(await screen.findByRole('menuitem', { name: 'Max' }));
    await waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
    });
    held.mockRestore();
    await press();
    const item = await screen.findByRole('menuitem', { name: 'Min' });
    await act(async () => {
      for (const f of frames) f(0);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(item).toBeInTheDocument();
    expect(screen.getByRole('menu')).toContainElement(document.activeElement as HTMLElement);
  });

  it('the cross takes a property off the card, with and without a value', async () => {
    const m = mountFields(over('rx0'));
    const box = (name: string) => within(m.card(1)).queryByRole('textbox', { name });
    const cross = (name: string) =>
      m.user.click(within(m.card(1)).getByRole('button', { name: `Remove ${name}` }));
    await m.property(1, 'Max');
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Max' }), '10');
    await m.property(1, 'Min');
    // Without a value.
    await cross('Min');
    expect(box('Min')).toBeNull();
    expect(box('Max')).toHaveValue('10');
    // With one.
    await cross('Max');
    expect(box('Max')).toBeNull();
    expect(m.last()?.overrides?.[0]?.set).toEqual({ decimals: 0 });
    // Offered again, and empty.
    await m.property(1, 'Min');
    await m.property(1, 'Max');
    expect(box('Min')).toHaveValue('');
    expect(box('Max')).toHaveValue('');
  });

  it('with every property shown, the cross still gives the focus a place', async () => {
    const m = mountFields(over('rx0'));
    for (const id of [
      'unit',
      'min',
      'max',
      'noValue',
      'displayName',
      'axisPlacement',
      'colour',
      'mappings',
      'style',
    ] as const) {
      await m.property(1, propName(id));
      // The new control takes the focus once the menu has gone.
      await waitFor(() => {
        expect(m.card(1).querySelector(`[data-part="${id}"]`)).toContainElement(
          document.activeElement as HTMLElement,
        );
      });
    }
    expect(within(m.card(1)).queryByRole('button', { name: 'Add property' })).toBeNull();
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'Remove Max' }));
    await waitFor(() => {
      expect(within(m.card(1)).getByRole('button', { name: 'Add property' })).toHaveFocus();
    });
  });

  it('what a newer version set is said on its card, and a refused save marks it', () => {
    const vis = {
      kind: 'line',
      fields: {
        defaults: { decimals: 1, glow: 1 },
        overrides: [
          { match: { by: 'name', name: 'rx0' }, set: { decimals: 1 } },
          { match: { by: 'name', name: 'rx1' }, set: { decimals: 1, style: { w: 2 } } },
          { match: { by: 'name', name: 'tx0' }, set: { decimals: 1 }, note: 'n' },
          { match: { by: 'value' }, set: { decimals: 1 } },
        ],
      },
    } as unknown as Vis;
    const said = 'Set by a newer version. Reload the page to edit this board.';
    const m = mountFields(vis, {
      errorAt: (s) => (s === '/overrides/1/set/style/w' ? 'Unknown field' : null),
    });
    expect(m.card(1)).not.toHaveTextContent(said);
    for (const n of [2, 3, 4]) expect(m.card(n)).toHaveTextContent(said);
    expect(screen.getByRole('group', { name: 'All series' })).toHaveTextContent(said);
    expect(within(m.card(2)).getByRole('alert')).toHaveTextContent(said);
    expect(within(m.card(3)).queryByRole('alert')).toBeNull();
  });

  it('the limit of 32 is said', () => {
    mountFields(over(...Array.from({ length: 32 }, (_, i) => `s${String(i)}`)));
    expect(screen.getByRole('button', { name: 'Add override' })).toBeDisabled();
    expect(screen.getByText('Up to 32 overrides')).toBeInTheDocument();
  });

  it('defaults: a line’s four, a stat’s two', async () => {
    const m = mountFields(LINE);
    const all = screen.getByRole('group', { name: 'All series' });
    await m.user.type(within(all).getByRole('textbox', { name: 'Decimals' }), '2');
    await m.user.type(within(all).getByRole('textbox', { name: 'Max' }), '9');
    expect(m.last()).toEqual({ defaults: { decimals: 2, max: 9 } });
    await m.user.clear(within(all).getByRole('textbox', { name: 'Decimals' }));
    await m.user.clear(within(all).getByRole('textbox', { name: 'Max' }));
    expect(m.calls.at(-1)).toEqual({ kind: 'line' });
  });

  it('a stat calls them tiles and has no axis', async () => {
    const m = mountFields({ kind: 'stat' });
    const all = screen.getByRole('group', { name: 'All tiles' });
    expect(within(all).getAllByRole('textbox')).toHaveLength(2);
    await m.add();
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'Add property' }));
    expect((await screen.findAllByRole('menuitem')).map((x) => x.textContent)).toEqual([
      'Unit',
      'Decimals',
      'Min',
      'Max',
      'No value',
      'Display name',
      'Colour',
      'Thresholds',
      'Mappings',
    ]);
  });

  it('a colour: its name, the last card’s wins on the rail, and where it does not show (T28-004)', async () => {
    const m = mountFields(LINE);
    await m.add();
    await m.property(1, 'Colour');
    expect(m.calls).toEqual([]);
    const row = within(m.card(1)).getByRole('radiogroup', { name: 'Colour' });
    expect(within(row).getAllByRole('radio')).toHaveLength(8);
    await m.user.click(within(row).getByRole('radio', { name: 'Coral' }));
    expect(m.last()?.overrides?.[0]?.set).toEqual({
      colour: { mode: 'fixed', token: 'series-6' },
    });
    expect(m.card(1)).toHaveTextContent('Coral');
    expect(m.card(1)).toHaveAttribute('data-hue', '6');
    expect(m.card(1).querySelector('[data-colour-note]')).toBeNull();
  });

  it('Mappings on a card: from the menu to its When, and stored in its override (#423)', async () => {
    const m = mountFields(
      { kind: 'stat', fields: { defaults: { noValue: 'none' } } },
      {
        values: {
          counted: true,
          numbers: new Map([
            [info('rx0', 0).key, [3]],
            [info('rx1', 1).key, [7]],
          ]),
          texts: new Map(),
        },
      },
    );
    await m.add();
    await m.property(1, 'Mappings');
    const card = m.card(1);
    const when = within(card).getByRole('textbox', { name: 'When' });
    await waitFor(() => {
      expect(when).toHaveFocus();
    });
    expect(card).toHaveTextContent('Not saved yet');
    // The values of its own fields alone.
    expect(within(card).getByRole('button', { name: '3, 1 times: add a mapping' })).toBeVisible();
    expect(within(card).queryByRole('button', { name: /^7/ })).toBeNull();
    await m.user.keyboard('0{Tab}DOWN{Tab}{ArrowRight}');
    expect(m.last()).toEqual({
      defaults: { noValue: 'none' },
      overrides: [
        {
          match: { by: 'name', name: 'rx0' },
          set: {
            mappings: [
              {
                match: { kind: 'value', value: 0 },
                text: 'DOWN',
                colour: { role: 'state', state: 'failing' },
              },
            ],
          },
        },
      ],
    });
    await m.user.click(within(card).getByRole('button', { name: 'Remove Mappings' }));
    expect(m.last()).not.toHaveProperty('overrides');
    expect(within(card).queryByRole('textbox', { name: 'When' })).toBeNull();
  });

  it('a card of a label column knows no unit and no thresholds; with numbers beside it, theirs (#423)', () => {
    const code = { ...info('code'), key: 'code', type: 'string' as const };
    const last = { ...info('Last'), key: 'Last' };
    const ok = {
      match: { kind: 'value' as const, value: 200 },
      colour: { role: 'state' as const, state: 'ok' as const },
    };
    const vis = (pattern: string): Vis => ({
      kind: 'table',
      unit: { id: 'percent' },
      thresholds: { direction: 'above', steps: [{ value: 80, state: 'failing', label: '' }] },
      fields: { overrides: [{ match: { by: 'regex', pattern }, set: { mappings: [ok] } }] },
    });
    const m = mountFields(vis('code'), { fields: [code, last] });
    expect(m.card(1)).not.toHaveTextContent('200 is 200 %');
    expect(m.card(1)).not.toHaveTextContent('Thresholds call');
    cleanup();
    const both = mountFields(vis('.*'), { fields: [code, last] });
    expect(both.card(1)).toHaveTextContent('200 is 200 %');
    expect(both.card(1)).toHaveTextContent('Thresholds call 200 failing.');
  });

  it('before a result the panel’s mappings count as there: an emptied card stays empty (#423)', async () => {
    const on = { match: { kind: 'value' as const, value: 0 }, text: 'x' };
    const m = mountFields(
      {
        kind: 'stat',
        fields: {
          defaults: { mappings: [on] },
          overrides: [{ match: { by: 'name', name: 'rx0' }, set: { mappings: [on] } }],
        },
      },
      { fields: null },
    );
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'Mapping 1 menu' }));
    await m.user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    expect(m.last()?.overrides?.[0]?.set).toEqual({ mappings: [] });
  });

  it('folding the section keeps what is typed on a card (#423)', async () => {
    const m = mountFields({ kind: 'stat' });
    await m.add();
    await m.property(1, 'Mappings');
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'When' }), '7');
    for (let i = 0; i < 2; i++)
      await m.user.click(screen.getByRole('button', { name: 'Overrides' }));
    expect(within(m.card(1)).getByRole('textbox', { name: 'When' })).toHaveValue('7');
  });

  it('a card says which mappings apply to it until it has its own; the defaults have them elsewhere (#423)', async () => {
    const on = (value: number) => ({ match: { kind: 'value' as const, value }, text: 'x' });
    const m = mountFields({
      kind: 'stat',
      fields: {
        defaults: { mappings: [on(0)] },
        overrides: [
          { match: { by: 'name', name: 'rx0' }, set: { decimals: 1 } },
          { match: { by: 'name', name: 'rx1' }, set: { mappings: [] } },
        ],
      },
    });
    expect(screen.queryAllByRole('list', { name: 'Mappings' })).toHaveLength(1);
    expect(m.card(2)).toHaveTextContent('None here: the values show as they are.');
    await m.property(1, 'Mappings');
    expect(m.card(1)).toHaveTextContent('The first one you add replaces them all.');
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'None here' }));
    expect(m.last()?.overrides?.[0]?.set).toEqual({ decimals: 1, mappings: [] });
  });

  it('a pie: a slice that gives way to a chosen colour has its new one on its card', () => {
    // Both slices would have the colour 3.
    const slice = (name: string, key: string) => ({ ...info(name), key });
    const fields = [slice('a', '01'), slice('e', '02')];
    const m = mountFields(
      {
        kind: 'pie',
        fields: {
          overrides: [
            {
              match: { by: 'name', name: 'a' },
              set: { colour: { mode: 'fixed', token: 'series-3' } },
            },
            { match: { by: 'name', name: 'e' }, set: { decimals: 1 } },
          ],
        },
      },
      { fields },
    );
    expect(m.card(1)).toHaveAttribute('data-hue', '3');
    expect(m.card(2)).toHaveAttribute('data-hue', '4');
  });

  it('a stat: five colours for all tiles, taken away with the focus kept; thresholds say they win', async () => {
    const m = mountFields({ kind: 'stat' });
    const all = screen.getByRole('group', { name: 'All tiles' });
    expect(
      within(all)
        .getAllByRole('radio')
        .map((x) => x.getAttribute('aria-label')),
    ).toEqual(['Blue', 'Green', 'Magenta', 'Teal', 'Violet']);
    await m.user.click(within(all).getByRole('radio', { name: 'Teal' }));
    expect(m.last()).toEqual({ defaults: { colour: { mode: 'fixed', token: 'series-5' } } });
    await m.user.click(within(all).getByRole('button', { name: 'Remove Colour' }));
    expect(m.calls.at(-1)).toEqual({ kind: 'stat' });
    expect(all).toContainElement(document.activeElement as HTMLElement);
    cleanup();
    mountFields({
      kind: 'stat',
      thresholds: { direction: 'above', steps: [{ value: 1, state: 'failing', label: '' }] },
    });
    expect(screen.getByRole('group', { name: 'All tiles' })).toHaveTextContent(
      'Thresholds colour this panel: this colour doesn’t show.',
    );
  });

  it('a bar gauge: By value ahead of the colours, for all bars and for one; a state wins', async () => {
    const m = mountFields({ kind: 'bargauge' });
    const all = screen.getByRole('group', { name: 'All bars' });
    const names = (of: HTMLElement) =>
      within(of)
        .getAllByRole('radio')
        .map((x) => x.getAttribute('aria-label'));
    expect(names(all)).toHaveLength(9);
    expect(names(all).slice(0, 2)).toEqual(['By value', 'Blue']);
    await m.user.click(within(all).getByRole('radio', { name: 'By value' }));
    expect(m.last()).toEqual({ defaults: { colour: { mode: 'value' } } });
    expect(within(all).getByRole('radio', { name: 'By value' })).toBeChecked();
    // One key from a colour, as they are one row.
    await m.user.keyboard('{ArrowRight}');
    expect(m.last()).toEqual({ defaults: { colour: { mode: 'fixed', token: 'series-1' } } });
    await m.add();
    await m.property(1, 'Colour');
    await m.user.click(within(m.card(1)).getByRole('radio', { name: 'By value' }));
    expect(m.last()?.overrides?.[0]?.set).toEqual({ colour: { mode: 'value' } });
    // A card whose fields are by value has no dot of a series' colour.
    expect(m.card(1).querySelector('[data-dot]')).toBeNull();
    await m.user.click(within(all).getByRole('button', { name: 'Remove Colour' }));
    expect(m.last()).not.toHaveProperty('defaults');
    cleanup();
    mountFields({
      kind: 'bargauge',
      thresholds: { direction: 'above', steps: [{ value: 1, state: 'failing', label: '' }] },
      fields: { defaults: { colour: { mode: 'value' } } },
    });
    expect(screen.getByRole('group', { name: 'All bars' })).toHaveTextContent(
      'Thresholds colour this panel: this colour doesn’t show.',
    );
  });

  it('no other kind offers By value', () => {
    for (const kind of ['line', 'stat', 'barchart', 'pie'] as const) {
      mountFields({
        kind,
        fields: {
          overrides: [
            {
              match: { by: 'name', name: 'rx0' },
              set: { colour: { mode: 'fixed', token: 'series-1' } },
            },
          ],
        },
      });
      expect(screen.getAllByRole('radio', { name: 'Blue' }).length).toBeGreaterThan(0);
      expect(screen.queryByRole('radio', { name: 'By value' })).toBeNull();
      cleanup();
    }
  });

  it('closing with a draft: the card says it would be lost and takes the focus', async () => {
    const m = mountFields(LINE, { fields: ['rx0'].map(info) });
    await m.add();
    act(() => {
      m.ask();
    });
    expect(screen.getByRole('alert')).toHaveTextContent('Close again to drop it');
    await waitFor(() => {
      expect(within(m.card(1)).getByRole('button', { name: 'Add property' })).toHaveFocus();
    });
  });

  it('a change from outside replaces the stored cards and keeps the draft', async () => {
    const m = mountFields(over('rx0'));
    await m.add();
    act(() => {
      m.outside(over('tx0'));
    });
    expect(
      m
        .cards()
        .map((c) => within(c).getByRole('combobox'))
        .map((x) => (x as HTMLInputElement).value),
    ).toEqual(['tx0', 'rx1']);
  });

  it('save errors show under their controls, and an older server’s refusal once', () => {
    mountFields(over('rx0'), {
      errorAt: (s) =>
        s === '/overrides/0/set/decimals' ? 'Bad decimals' : s === '' ? 'Not supported' : null,
    });
    expect(screen.getByText('Bad decimals')).toBeInTheDocument();
    expect(screen.getByText('Not supported')).toBeInTheDocument();
  });

  it('read-only disables every control', () => {
    mountFields(over('rx0'), { readOnly: true });
    for (const x of [...screen.getAllByRole('textbox'), screen.getByRole('combobox')]) {
      expect(x).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: 'Add override' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Override 1 menu' })).toBeDisabled();
  });

  it('Add override never stores a name that no validator takes', async () => {
    const long = 'x'.repeat(300);
    const m = mountFields(LINE, { fields: [long, 'rx0'].map(info) });
    await m.add();
    const name = (n: number) => within(m.card(n)).getByRole('combobox', { name: 'Name' });
    expect(name(1)).toHaveValue('rx0');
    // None left that is valid: the name is the user's to give.
    await m.add();
    expect(name(2)).toHaveValue('');
    await m.property(2, 'Decimals');
    await m.user.type(within(m.card(2)).getByRole('textbox', { name: 'Decimals' }), '2');
    expect(m.calls).toEqual([]);
    expect(m.card(2)).toHaveTextContent('Not saved yet');
  });

  it('what another version stored survives every edit', async () => {
    const styled = { match: { by: 'name', name: 'rx0' }, set: { decimals: 1, style: { w: 2 } } };
    const only = { match: { by: 'name', name: 'rx1' }, set: { style: { w: 3 } }, note: 'n' };
    const value = { match: { by: 'value', op: 'gt', value: 3 }, set: { decimals: 4 } };
    const m = mountFields({
      kind: 'line',
      fields: { overrides: [styled, only, value], more: { a: 1 } },
    } as unknown as Vis);
    const stored = () => m.last() as unknown as { overrides: unknown[]; more: unknown };
    // Edits of the card itself, of another card, a move, a draft beside them.
    const decimals = within(m.card(1)).getByRole('textbox', { name: 'Decimals' });
    await m.user.clear(decimals);
    await m.user.type(decimals, '3');
    const edited = { ...styled, set: { style: { w: 2 }, decimals: 3 } };
    expect(stored().overrides).toEqual([edited, only, value]);
    await m.add();
    await m.menu(3, 'Move up');
    expect(stored().overrides).toEqual([edited, value, only]);
    await m.menu(1, 'Remove');
    await m.user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(stored().overrides).toEqual([edited, value, only]);
    const all = screen.getByRole('group', { name: 'All series' });
    await m.user.type(within(all).getByRole('textbox', { name: 'Max' }), '9');
    expect(stored().overrides).toEqual([edited, value, only]);
    expect(stored().more).toEqual({ a: 1 });
    expect(m.card(2)).toHaveTextContent('kept as it is');
  });

  it('a refused limit is applied once the other one allows it', async () => {
    const m = mountFields({
      kind: 'line',
      fields: { overrides: [{ match: { by: 'name', name: 'rx0' }, set: { max: 10 } }] },
    });
    await m.property(1, 'Min');
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Min' }), '20');
    expect(screen.getByText('Min must be below Max.')).toBeInTheDocument();
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Max' }), '0');
    expect(m.last()?.overrides?.[0]?.set).toEqual({ max: 100, min: 20 });
    expect(screen.queryByText('Min must be below Max.')).toBeNull();
    // The same when the other limit goes.
    const min = within(m.card(1)).getByRole('textbox', { name: 'Min' });
    await m.user.type(min, '0');
    expect(screen.getByText('Min must be below Max.')).toBeInTheDocument();
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'Remove Max' }));
    expect(m.last()?.overrides?.[0]?.set).toEqual({ min: 200 });
    expect(screen.queryByText('Min must be below Max.')).toBeNull();
  });

  it('an emptied matcher keeps the one from before the edit', async () => {
    const m = mountFields(over('rx0'));
    const name = within(m.card(1)).getByRole('combobox', { name: 'Name' });
    await m.user.click(name);
    await m.user.keyboard('{End}{Backspace}{Backspace}{Backspace}');
    expect(name).toHaveValue('');
    expect(names(m.last())).toEqual(['rx0']);
    expect(m.card(1)).toHaveTextContent('Still applies to rx0');
  });

  it('going back to a kind of matcher shows the one that still applies', async () => {
    const m = mountFields({
      kind: 'line',
      fields: { overrides: [{ match: { by: 'regex', pattern: '^rx.*' }, set: { decimals: 1 } }] },
    });
    await m.choose(m.card(1), /Series with$/, /^Type$/);
    expect(m.card(1)).toHaveTextContent('Still applies to ^rx.*');
    await m.choose(m.card(1), /Series with$/, /^Regex$/);
    expect(within(m.card(1)).getByRole('textbox', { name: 'Regex' })).toHaveValue('^rx.*');
    expect(m.calls).toEqual([]);
  });

  it('a custom unit without a suffix says what the chart still shows', async () => {
    const m = mountFields({
      kind: 'line',
      fields: {
        overrides: [{ match: { by: 'name', name: 'rx0' }, set: { unit: { id: 'bits' } } }],
      },
    });
    await m.choose(m.card(1), /^(?!Remove).*Unit$/, /^Custom/);
    expect(m.card(1)).toHaveTextContent('Still Bits (SI) until a suffix is set');
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Suffix' }), 'q');
    expect(m.card(1)).not.toHaveTextContent('Still Bits');
  });

  it('closing with a card that lacks only its series says so', async () => {
    const m = mountFields(LINE, { fields: null });
    await m.add();
    await m.property(1, 'Decimals');
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Decimals' }), '2');
    act(() => {
      m.ask();
    });
    expect(screen.getByRole('alert')).toHaveTextContent(
      'This override has no series yet. Close again to drop it.',
    );
  });

  it('a screen reader hears the count while the matcher is edited, and what Undo undoes', async () => {
    const m = mountFields(over('rx0', 'rx1'));
    const chip = () => m.card(1).querySelector('[data-match-chip]');
    expect(chip()).toHaveAttribute('aria-live', 'off');
    await m.user.click(within(m.card(1)).getByRole('combobox', { name: 'Name' }));
    expect(chip()).toHaveAttribute('aria-live', 'polite');
    await m.user.tab();
    expect(chip()).toHaveAttribute('aria-live', 'off');
    await m.menu(1, 'Remove');
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAccessibleDescription(
      'Removed the override of rx0',
    );
  });

  it('the header counts the stored overrides, not the drafts', async () => {
    const m = mountFields(over('rx0'));
    await m.add();
    expect(document.querySelector('[data-override-count]')).toHaveTextContent('1');
  });

  it('a stat speaks of tiles throughout', async () => {
    const m = mountFields({ kind: 'stat' }, { fields: ['a'].map(info) });
    await m.add();
    await m.add();
    expect(within(m.card(1)).getByRole('button', { name: /Tiles with$/ })).toBeInTheDocument();
    expect(m.card(2)).toHaveTextContent('say which tiles it is for');
    await m.user.type(within(m.card(2)).getByRole('combobox', { name: 'Name' }), 'zz');
    expect(m.card(2)).toHaveTextContent('matches 0 tiles');
  });
});

// #565 part C: tiles, bars and slices.
describe('Overrides section on the tile and category kinds', () => {
  const steps = [{ value: 80, state: 'failing' as const, label: '' }];
  const hosts = ['cpu', 'mem'].map(info);
  const mem = (set: object): NonNullable<Vis['fields']> => ({
    overrides: [{ match: { by: 'name', name: 'mem' }, set }],
  });

  it('speaks of tiles, bars and slices', () => {
    for (const [kind, all, using] of [
      ['gauge', 'All tiles', 'Tiles with'],
      ['bullet', 'All tiles', 'Tiles with'],
      ['bargauge', 'All bars', 'Bars with'],
      ['barchart', 'All bars', 'Bars with'],
      ['pie', 'All slices', 'Slices with'],
    ] as const) {
      const m = mountFields({ kind, fields: mem({ decimals: 1 }) }, { fields: hosts });
      expect(screen.getByRole('group', { name: all })).toBeInTheDocument();
      expect(
        within(m.card(1)).getByRole('button', { name: new RegExp(`${using}$`) }),
      ).toBeInTheDocument();
      cleanup();
    }
  });

  it('a gauge’s card stores a unit and a range of its own', async () => {
    const m = mountFields({ kind: 'gauge', unit: { id: 'percent' } }, { fields: hosts });
    await m.add();
    await m.property(1, 'Unit');
    await m.choose(m.card(1), /^(?!Remove).*Unit$/, /^Bytes \(IEC\)/);
    await m.property(1, 'Max');
    await m.user.type(within(m.card(1)).getByRole('textbox', { name: 'Max' }), '1e9');
    expect(m.last()?.overrides?.[0]?.set).toEqual({ unit: { id: 'bytes' }, max: 1e9 });
  });

  it('says which of the panel’s settings do not apply to a tile of another unit', () => {
    const text = (vis: Vis): string => {
      const m = mountFields(vis, { fields: hosts });
      const note = m.card(1).querySelector('[data-unit-apart]')?.textContent ?? '';
      cleanup();
      return note;
    };
    const bytes = mem({ unit: { id: 'bytes' } });
    const thresholds = { direction: 'above' as const, steps };
    const unit = { id: 'percent' };
    expect(text({ kind: 'gauge', unit, thresholds, fields: bytes })).toBe(
      'The panel’s thresholds are in %, so they don’t apply here.',
    );
    expect(text({ kind: 'bullet', unit, options: { target: 90 }, fields: bytes })).toBe(
      'The panel’s target is in %, so it doesn’t apply here.',
    );
    expect(
      text({ kind: 'bullet', unit, thresholds, options: { target: 90, max: 95 }, fields: bytes }),
    ).toBe('The panel’s thresholds, target and limits are in %, so they don’t apply here.');
    // A limit of the tile's own is not missed.
    expect(
      text({
        kind: 'gauge',
        unit,
        options: { max: 95 },
        fields: mem({ unit: { id: 'bytes' }, max: 9 }),
      }),
    ).toBe('');
    // Of one dimension, on a panel without a unit, and with nothing to miss: nothing to say.
    expect(text({ kind: 'gauge', unit: { id: 'bytesSI' }, thresholds, fields: bytes })).toBe('');
    expect(text({ kind: 'gauge', thresholds, fields: bytes })).toBe('');
    expect(text({ kind: 'gauge', unit: { id: 'none' }, thresholds, fields: bytes })).toBe('');
    expect(text({ kind: 'gauge', unit, fields: bytes })).toBe('');
  });

  it('compares the units at the rate of the query, as the drawing does (code review C1, 2)', () => {
    const thresholds = { direction: 'above' as const, steps };
    const note = (panelUnit: string, own: string, ...rates: boolean[]): string => {
      const fields = rates.map((rateApplied, i) => ({
        ...info(`m${String(i)}`, i),
        source: { ref: 'A' as const, rateApplied },
      }));
      const m = mountFields(
        {
          kind: 'gauge',
          unit: { id: panelUnit },
          thresholds,
          fields: {
            overrides: [{ match: { by: 'type', type: 'number' }, set: { unit: { id: own } } }],
          },
        },
        { fields },
      );
      const text = m.card(1).querySelector('[data-unit-apart]')?.textContent ?? '';
      cleanup();
      return text;
    };
    for (const [a, b] of [
      ['bytesPerSecond', 'bytes'],
      ['bytes', 'bytesPerSecond'],
      ['perSecond', 'count'],
      ['bitsPerSecond', 'bits'],
    ] as const) {
      expect(note(a, b, true), `${a} ${b}`).toBe('');
      expect(note(a, b, false), `${a} ${b}`).toContain('don’t apply here');
    }
    expect(note('bytes', 'percent', true)).toBe(
      'The panel’s thresholds are in B/s, so they don’t apply here.',
    );
    // A tile of a rated query and one of another.
    expect(note('bytes', 'bytesPerSecond', true, false)).toBe(
      'The panel’s thresholds are in B, so they don’t apply to some of these tiles.',
    );
  });

  it('a bar chart has one unit: Unit is there, off, and the section says why', async () => {
    for (const [kind, why] of [
      ['barchart', /^These bars share one axis, so they have one unit\. Set it under Unit\.$/],
      ['pie', /^These slices share one whole, so they have one unit\. Set it under Unit\.$/],
    ] as const) {
      const m = mountFields({ kind }, { fields: hosts });
      await m.add();
      expect(screen.getByText(why)).toBeInTheDocument();
      await m.user.click(within(m.card(1)).getByRole('button', { name: 'Add property' }));
      expect(await screen.findByRole('menuitem', { name: 'Unit' })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      cleanup();
    }
  });

  it('Min and Max show the range their one tile has now', async () => {
    const scales = {
      all: { min: 0, max: 100 },
      own: {
        [hosts[1]?.key ?? '']: { scale: { min: 0, max: 5e9 }, ranges: [], judged: true },
      },
    };
    const place = async (match: FieldMatcher): Promise<string | null> => {
      const m = mountFields(
        { kind: 'gauge', fields: { overrides: [{ match, set: { decimals: 1 } }] } },
        { fields: hosts, scales },
      );
      await m.property(1, 'Max');
      const got = within(m.card(1))
        .getByRole('textbox', { name: 'Max' })
        .getAttribute('placeholder');
      cleanup();
      return got;
    };
    expect(await place({ by: 'name', name: 'mem' })).toBe('5000000000');
    expect(await place({ by: 'name', name: 'cpu' })).toBe('100');
    expect(await place({ by: 'type', type: 'number' })).toBe('');
  });
});

// #422, T28-003, T28 §4.2: thresholds of an override's fields, the same field as the panel's.
describe('unit:fields-editor: thresholds', () => {
  const steps = (value: number, mode?: 'percent') => ({
    direction: 'above' as const,
    ...(mode === undefined ? {} : { mode }),
    steps: [{ value, state: 'failing' as const, label: '' }],
  });
  const GAUGE: Vis = {
    kind: 'gauge',
    unit: { id: 'bytes' },
    thresholds: steps(80),
    options: { min: 0, max: 500 },
  };
  const own = (set: NonNullable<NonNullable<Vis['fields']>['overrides']>[number]['set']): Vis => ({
    ...GAUGE,
    fields: { overrides: [{ match: { by: 'name', name: 'rx0' }, set }] },
  });
  const block = (m: ReturnType<typeof mountFields>) =>
    within(within(m.card(1)).getByRole('group', { name: 'Thresholds' }));

  it('starts with a copy of the panel’s, is edited and removed', async () => {
    const m = mountFields(GAUGE);
    await m.add();
    await m.property(1, 'Thresholds');
    expect(m.last()?.overrides?.[0]?.set.thresholds).toEqual(steps(80));
    const value = await block(m).findByRole('textbox', { name: 'Value' });
    await m.user.clear(value);
    expect(value).toHaveValue('');
    expect(block(m).getByText('Enter a number')).toBeVisible();
    // While a number is typed, nothing else of the card waits for it.
    await m.property(1, 'Decimals');
    // The new property takes the focus a frame later.
    await waitFor(() => {
      expect(document.activeElement?.closest('[data-part="decimals"]')).not.toBeNull();
    });
    await m.user.type(value, '10');
    expect(m.last()?.overrides?.[0]?.set.thresholds).toEqual(steps(10));
    expect(block(m).getByPlaceholderText('≥ 10 B')).toBeInTheDocument();
    await m.user.click(within(m.card(1)).getByRole('button', { name: 'Remove Thresholds' }));
    expect(JSON.stringify(m.last() ?? {})).not.toContain('thresholds');
    expect(within(m.card(1)).queryByRole('group', { name: 'Thresholds' })).toBeNull();
  });

  it('the last step goes with the property', async () => {
    const m = mountFields(own({ decimals: 1, thresholds: steps(10) }));
    await m.user.click(await block(m).findByRole('button', { name: 'Remove threshold 1' }));
    expect(m.last()?.overrides?.[0]?.set).toEqual({ decimals: 1 });
  });

  it('percent is of the card’s limits, and the numbers go along', async () => {
    const m = mountFields(own({ max: 1000, thresholds: steps(800) }));
    await m.user.click(block(m).getByRole('radio', { name: 'Percent' }));
    expect(m.last()?.overrides?.[0]?.set.thresholds).toEqual(steps(80, 'percent'));
    expect(block(m).getByText('0 % is 0 B, 100 % is 1000 B.')).toBeVisible();
    expect(await block(m).findByPlaceholderText('≥ 800 B')).toBeInTheDocument();
    await m.user.click(block(m).getByRole('radio', { name: 'Values' }));
    expect(m.last()?.overrides?.[0]?.set.thresholds).toEqual(steps(800));
  });

  it('says when the panel’s percents have no limits here', () => {
    const percent = { ...own({ unit: { id: 'seconds' } }), thresholds: steps(80, 'percent') };
    const m = mountFields(percent);
    expect(within(m.card(1)).getByText(/needs Min and Max here/)).toBeVisible();
    cleanup();
    const crossed = mountFields({ ...own({ min: 600 }), thresholds: steps(80, 'percent') });
    expect(within(crossed.card(1)).getByText(/Min is not below Max here/)).toBeVisible();
    cleanup();
    const fine = mountFields({ ...own({ max: 1000 }), thresholds: steps(80, 'percent') });
    expect(within(fine.card(1)).queryByText(/nothing is judged/)).toBeNull();
  });

  it('a table’s column has them in values only', () => {
    const m = mountFields({ ...own({ thresholds: steps(10) }), kind: 'table', options: {} });
    expect(block(m).queryByRole('radio')).toBeNull();
  });

  it('a mapping that calls a value healthy is judged by them', async () => {
    const healthy = [
      { match: { kind: 'value' as const, value: 50 }, colour: { role: 'state', state: 'ok' } },
    ] as const;
    const mapped = (value: number) => own({ thresholds: steps(value), mappings: [...healthy] });
    const m = mountFields(mapped(10));
    expect(await within(m.card(1)).findByText(/Thresholds call 50 failing/)).toBeVisible();
    cleanup();
    const n = mountFields(mapped(60));
    expect(within(n.card(1)).queryByText(/Thresholds call/)).toBeNull();
  });
});
