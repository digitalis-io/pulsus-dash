/**
 * `unit:board-variables-editor` (#300; SRF-017, T08-007, T08-008): the Edit toolbar's Variables
 * dialog. Add defines a variable; the fields that do not apply to the kind are hidden; each
 * problem shows under its field as the user types; a reorder that breaks the order rule is refused
 * with its message; the preview lists the values `POST /variables/values` returns, and the server's
 * refusal in place; Done hands the list to the draft and focus returns to the trigger.
 */
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { ApiError, type BoardVariable, type VariableValues } from '../../api/types';
import { ApiContext } from '../../app/providers';
import { renderRouted } from '../../test/routedHarness';
import { BoardVariablesButton } from './BoardVariablesButton';

const URL = '/?from=2026-01-01T00:00:00.000Z&to=2026-01-01T01:00:00.000Z&refresh=off';
const FROM = Date.parse('2026-01-01T00:00:00.000Z');
const TO = Date.parse('2026-01-01T01:00:00.000Z');

const NODE: BoardVariable = {
  name: 'node',
  label: 'Node',
  kind: 'query',
  query: { lang: 'promql', text: 'label_values(vars_uptime, instance)' },
  multi: true,
  includeAll: true,
  allValue: '.+',
  default: ['$__all'],
  sort: 'alphaAsc',
  refresh: 'timeChange',
};
const DISK: BoardVariable = {
  name: 'disk',
  label: 'Disk',
  kind: 'query',
  query: { lang: 'promql', text: 'label_values(disk{instance=~"$node"}, device)' },
  multi: false,
  includeAll: false,
  sort: 'none',
  refresh: 'load',
};

function mount(
  variables: readonly BoardVariable[],
  values: (query: string) => Promise<VariableValues> = () =>
    Promise.resolve({
      planned: { label: '', match: null },
      values: ['n2', 'n1'],
      truncated: false,
    }),
) {
  const api = new StubApi();
  const spy = vi
    .spyOn(api, 'variableValues')
    .mockImplementation((_tenant, req) => values(req.query));
  const onChange = vi.fn<(vs: readonly BoardVariable[]) => void>();
  const user = userEvent.setup();
  renderRouted(
    <ApiContext.Provider value={api}>
      <BoardVariablesButton
        variables={variables}
        busy={false}
        tenant="demo"
        uid="b-1"
        address={new Map()}
        timeReady
        onChange={onChange}
      />
    </ApiContext.Provider>,
    { url: URL },
  );
  const trigger = () => screen.getByRole('button', { name: /^Variables/ });
  const dialog = () => screen.getByRole('dialog', { name: 'Board variables' });
  const field = (name: string) => within(dialog()).getByRole('textbox', { name });
  return { user, onChange, spy, trigger, dialog, field };
}

/** The text of the error linked to `el` (aria-describedby). */
function errorOf(el: HTMLElement): string {
  const ids = (el.getAttribute('aria-describedby') ?? '').split(' ').filter((x) => x !== '');
  return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
}

describe('unit:board-variables-editor', () => {
  it('All means: any value, or the values in the list, which has no All value (#888 A3f)', async () => {
    const m = mount([NODE]);
    await m.user.click(m.trigger());
    const pick = async (from: string, to: string) => {
      await m.user.click(within(m.dialog()).getByRole('button', { name: `${from} All means` }));
      await m.user.click(await screen.findByRole('option', { name: to }));
    };
    expect(m.field('All value')).toHaveValue('.+');
    await pick('Any value', 'The values in the list');
    expect(within(m.dialog()).queryByRole('textbox', { name: 'All value' })).toBeNull();
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(m.onChange).toHaveBeenCalledTimes(1);
    });
    const { allValue, ...rest } = NODE;
    expect(allValue).toBe('.+');
    expect(m.onChange.mock.lastCall?.[0]).toEqual([{ ...rest, allMode: 'listed' }]);
  });

  it('a text variable: its default, and whether it is a regular expression (#888)', async () => {
    const m = mount([{ name: 'q', label: 'Search', kind: 'constant', values: ['x'] }]);
    await m.user.click(m.trigger());
    await m.user.click(within(m.dialog()).getByRole('button', { name: /Kind/ }));
    await m.user.click(await screen.findByRole('option', { name: 'Text' }));
    for (const name of ['Value', 'Values', 'All value', 'Values query'])
      expect(within(m.dialog()).queryByRole('textbox', { name })).toBeNull();
    expect(within(m.dialog()).getByText('(empty)')).toBeVisible();
    await m.user.type(m.field('Default'), '$a(');
    expect(within(m.dialog()).getByText('$a(')).toBeVisible();
    expect(m.field('Default')).toBeValid();
    await m.user.click(
      within(m.dialog()).getByRole('checkbox', { name: 'The text is a regular expression' }),
    );
    expect(m.field('Default')).toBeInvalid();
    expect(errorOf(m.field('Default'))).toContain('A ( or [ is not closed');
    await m.user.type(m.field('Default'), '|b)');
    expect(m.field('Default')).toBeValid();
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(m.onChange).toHaveBeenCalledTimes(1);
    });
    expect(m.onChange.mock.lastCall?.[0]).toEqual([
      { name: 'q', label: 'Search', kind: 'text', default: ['$$a(|b)'], pattern: true },
    ]);
  });

  it('defines the node query variable; Done hands it over and focus returns', async () => {
    const m = mount([]);
    expect(m.trigger()).toHaveTextContent('Variables');
    await m.user.click(m.trigger());
    expect(within(m.dialog()).getByText(/No variables yet/)).toBeVisible();
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Add variable' }));
    expect(m.field('Name')).toHaveValue('var1');
    // A query variable: no Values field.
    expect(within(m.dialog()).queryByRole('textbox', { name: 'Values' })).toBeNull();
    await m.user.clear(m.field('Name'));
    await m.user.type(m.field('Name'), 'node');
    await m.user.type(m.field('Label'), 'Node');
    await m.user.type(m.field('Values query'), 'label_values(vars_uptime, instance)');
    await m.user.click(within(m.dialog()).getByRole('checkbox', { name: 'Several values' }));
    await m.user.click(within(m.dialog()).getByRole('checkbox', { name: 'Include All' }));
    await m.user.type(m.field('All value'), '.+');
    await m.user.click(within(m.dialog()).getByRole('checkbox', { name: 'Default to All' }));
    await waitFor(() => {
      expect(m.spy).toHaveBeenCalled();
    });
    expect(m.spy.mock.lastCall?.[1]).toMatchObject({
      lang: 'promql',
      query: 'label_values(vars_uptime, instance)',
      fromMs: FROM,
      toMs: TO,
    });
    const preview = within(m.dialog()).getByRole('region', { name: 'Value preview' });
    expect(await within(preview).findByText('n1')).toBeVisible();
    expect(within(preview).getByText('n2')).toBeVisible();
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(m.onChange).toHaveBeenCalledTimes(1);
    });
    expect(m.onChange.mock.lastCall?.[0]).toEqual([
      {
        name: 'node',
        label: 'Node',
        kind: 'query',
        query: { lang: 'promql', text: 'label_values(vars_uptime, instance)' },
        multi: true,
        includeAll: true,
        allValue: '.+',
        default: ['$__all'],
        sort: 'none',
        refresh: 'load',
      },
    ]);
    await waitFor(() => {
      expect(m.trigger()).toHaveFocus();
    });
  });

  it('a custom variable hides the query keys; a default not in its values shows under Default', async () => {
    const m = mount([]);
    await m.user.click(m.trigger());
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Add variable' }));
    await m.user.click(within(m.dialog()).getByRole('button', { name: /Kind$/ }));
    await m.user.click(await screen.findByRole('option', { name: 'Custom' }));
    expect(within(m.dialog()).queryByRole('textbox', { name: 'Values query' })).toBeNull();
    expect(within(m.dialog()).queryByRole('button', { name: /Refresh$/ })).toBeNull();
    await m.user.type(m.field('Values'), 'prod{Enter}dev');
    expect(errorOf(m.field('Values'))).toBe('');
    await m.user.type(m.field('Default'), 'stage');
    expect(errorOf(m.field('Default'))).toBe('Invalid default');
    await m.user.clear(m.field('Default'));
    await m.user.type(m.field('Default'), 'dev');
    expect(errorOf(m.field('Default'))).toBe('');
    // A constant has one value and none of the choice keys.
    await m.user.click(within(m.dialog()).getByRole('button', { name: /Kind$/ }));
    await m.user.click(await screen.findByRole('option', { name: 'Constant' }));
    expect(within(m.dialog()).queryByRole('checkbox', { name: 'Several values' })).toBeNull();
    expect(within(m.dialog()).queryByRole('textbox', { name: 'Default' })).toBeNull();
    expect(m.field('Value')).toHaveValue('prod');
  });

  it('an earlier variable that uses a later one shows the order message under Query', async () => {
    const m = mount([DISK, NODE]);
    expect(m.trigger()).toHaveTextContent('Variables (2)');
    await m.user.click(m.trigger());
    expect(errorOf(m.field('Values query'))).toBe('Uses a later variable');
    const list = within(m.dialog()).getByRole('list', { name: 'Variables' });
    expect(within(list).getAllByRole('button')[0]).toHaveAccessibleDescription('Has problems');
  });

  it('a reorder that breaks the order rule is refused with its message', async () => {
    const m = mount([NODE, DISK]);
    await m.user.click(m.trigger());
    const list = within(m.dialog()).getByRole('list', { name: 'Variables' });
    await m.user.click(within(list).getByRole('button', { name: /^Disk/ }));
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Move up' }));
    expect(
      within(m.dialog()).getByText('Disk would use a later variable: not moved'),
    ).toBeVisible();
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([expect.stringMatching(/^Node/), expect.stringMatching(/^Disk/)]);
    // Alt+ArrowUp on the row is the same move, refused the same way.
    within(list).getByRole('button', { name: /^Disk/ }).focus();
    await m.user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(within(list).getAllByRole('button')[1]).toHaveTextContent(/^Disk/);
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(m.onChange).toHaveBeenCalledTimes(1);
    });
    expect(m.onChange.mock.lastCall?.[0]).toEqual([NODE, DISK]);
  });

  it('duplicate and delete; the preview shows the server’s refusal in place', async () => {
    const m = mount([NODE], () =>
      Promise.reject(new ApiError('invalid', 'unknown metric vars_nope')),
    );
    await m.user.click(m.trigger());
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Duplicate' }));
    expect(m.field('Name')).toHaveValue('node_copy');
    const preview = within(m.dialog()).getByRole('region', { name: 'Value preview' });
    expect(await within(preview).findByText('unknown metric vars_nope')).toBeVisible();
    await m.user.click(within(m.dialog()).getByRole('button', { name: 'Delete' }));
    await m.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(m.onChange).toHaveBeenCalledTimes(1);
    });
    expect(m.onChange.mock.lastCall?.[0]).toEqual([NODE]);
  });
});
