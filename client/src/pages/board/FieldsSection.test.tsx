/**
 * The panel editor's Overrides section (#565 part A; T28 §4.2, VIZ-140, VIZ-144): cards are drafts
 * until they set something, a property stores nothing until it has a value, invalid values are shown
 * and not applied, the chip counts the preview's fields, and focus after every action has a place.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fieldMessage } from '../../boards/fieldMessages';
import { info, mountFields, type Vis } from '../../test/fieldsSectionKit';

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
    for (const p of ['Max', 'Name', 'Unit', 'Axis', 'Decimals']) await m.property(1, p);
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
    await m.property(1, 'Name');
    await m.user.type(within(card).getByRole('textbox', { name: 'Name' }), 'In');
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
    await m.choose(m.card(1), /Fields with$/, /^Regex$/);
    const pattern = within(m.card(1)).getByRole('textbox', { name: 'Regex' });
    expect(pattern).toHaveValue('rx0');
    await m.user.clear(pattern);
    await m.user.type(pattern, '^rx.*');
    expect(m.card(1)).toHaveTextContent('matches 2');
    await m.user.clear(pattern);
    await m.user.type(pattern, '^zz$');
    expect(m.card(1)).toHaveTextContent('matches 0 fields');
    expect(m.calls).toEqual([]);
  });

  it('before a result the chip says nothing', async () => {
    const m = mountFields(LINE, { fields: null });
    await m.add();
    expect(m.card(1)).not.toHaveTextContent('matches');
  });

  it('an invalid matcher is not applied, and the card says what it keeps', async () => {
    const m = mountFields(over('rx0'));
    await m.choose(m.card(1), /Fields with$/, /^Regex$/);
    const n = m.calls.length;
    const pattern = within(m.card(1)).getByRole('textbox', { name: 'Regex' });
    await m.user.clear(pattern);
    await m.user.type(pattern, '(?=a)');
    expect(screen.getByText(fieldMessage('board.fields.regex.invalid'))).toBeInTheDocument();
    expect(m.card(1)).toHaveTextContent('Still applies to rx0');
    expect(m.calls).toHaveLength(n);
    // Type chooses nothing by itself.
    await m.choose(m.card(1), /Fields with$/, /^Type$/);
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
    await m.choose(m.card(2), /Fields with$/, /^Type$/);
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
      'Name',
    ]);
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
});
