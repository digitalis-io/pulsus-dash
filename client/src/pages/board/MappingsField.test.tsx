/**
 * unit:mappings-editor (#423; VIZ-141, VIZ-144, VIZ-067, T28-005, T28 §4.2): the editor of value mappings, by its
 * keys: one field says what matches, the row that waits becomes a mapping, and a list says where it would mislead.
 */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FieldMapping } from '../../api/types';
import { MappingsField, type MappingsFieldProps } from './MappingsField';

afterEach(cleanup);

const state = (s: 'ok' | 'watch' | 'failing' | 'unknown') => ({ role: 'state' as const, state: s });
const DOWN: FieldMapping = {
  match: { kind: 'value', value: 0 },
  text: 'DOWN',
  colour: state('failing'),
};
const UP: FieldMapping = { match: { kind: 'value', value: 1 }, text: 'UP', colour: state('ok') };
const range = (gte: number, lte: number): FieldMapping => ({
  match: { kind: 'range', gte, lte },
  text: 'x',
});

function mount(list: readonly FieldMapping[] | undefined, o: Partial<MappingsFieldProps> = {}) {
  const calls: (readonly FieldMapping[] | undefined)[] = [];
  let outside: (v: readonly FieldMapping[] | undefined) => void = () => undefined;
  function Caller() {
    const [v, setV] = useState(list);
    outside = setV;
    return (
      <MappingsField
        kind="stat"
        at="panel"
        owner={{ id: 'panel', about: 'panel' }}
        holds="numbers"
        inherited={false}
        reads={null}
        thresholds={[]}
        mean={false}
        now={[]}
        counted
        errorAt={() => null}
        readOnly={false}
        {...o}
        value={v}
        onChange={(next) => {
          calls.push(next);
          setV(next);
        }}
      />
    );
  }
  render(<Caller />);
  const rows = (): HTMLElement[] =>
    within(screen.getByRole('list', { name: 'Mappings' })).getAllByRole('group');
  const row = (n: number): HTMLElement => rows()[n - 1] as HTMLElement;
  return {
    user: userEvent.setup(),
    calls,
    last: () => calls.at(-1),
    rows,
    row,
    when: (n: number) => within(row(n)).getByRole('textbox', { name: 'When' }),
    show: (n: number) => within(row(n)).getByRole('textbox', { name: 'Show' }),
    outside: (v: readonly FieldMapping[] | undefined) => {
      outside(v);
    },
  };
}

const focused = (el: HTMLElement): Promise<void> =>
  waitFor(() => {
    expect(el).toHaveFocus();
  });

describe('mappings by hand', () => {
  it('0 Tab DOWN Tab, one arrow: down in red, then up in green, by keys alone', async () => {
    const m = mount(undefined);
    m.when(1).focus();
    await m.user.keyboard('0{Tab}DOWN{Tab}{ArrowRight}');
    expect(m.last()).toEqual([DOWN]);
    expect(within(m.row(1)).getByRole('radio', { name: 'Failing' })).toBeChecked();
    expect(m.row(1)).toHaveAccessibleName('Mapping 1, 0 shows DOWN, Failing');
    // The empty row became the mapping, and a new one follows it.
    expect(m.rows()).toHaveLength(2);
    expect(m.row(2)).toHaveAccessibleName('New mapping');
    // On to the ⋯ menu and to the next When.
    await m.user.keyboard('{Tab}{Tab}1{Tab}UP{Tab}{ArrowRight>4/}');
    expect(m.last()).toEqual([DOWN, UP]);
  });

  it('Enter goes on: from When to Show, from Show and the colours to the next When', async () => {
    const m = mount([DOWN, UP]);
    m.when(1).focus();
    await m.user.keyboard('{Enter}');
    expect(m.show(1)).toHaveFocus();
    await m.user.keyboard('{Enter}');
    expect(m.when(2)).toHaveFocus();
    await m.user.keyboard('{Tab}{Tab}{Enter}');
    expect(m.when(3)).toHaveFocus();
    expect(m.calls).toEqual([]);
  });

  it('what is no match is said once the field is left, and the last valid one stays', async () => {
    const m = mount([DOWN]);
    await m.user.clear(m.when(1));
    await m.user.type(m.when(1), '80%');
    expect(m.row(1)).not.toHaveTextContent('Enter a number');
    await m.user.keyboard('{Tab}');
    expect(m.row(1)).toHaveTextContent(
      'Enter a number, a range such as 1 to 5, or >= 80. Until then it takes 80.',
    );
    expect(m.when(1)).toBeInvalid();
    await m.user.type(m.when(1), '{Backspace}');
    await m.user.keyboard('{Enter}');
    expect(m.last()?.[0]?.match).toEqual({ kind: 'value', value: 80 });
    expect(m.when(1)).toBeValid();
  });

  it('Enter on a When that is none stays there and says so', async () => {
    const m = mount(undefined);
    await m.user.type(m.when(1), 'abc{Enter}');
    expect(m.when(1)).toHaveFocus();
    expect(m.row(1)).toHaveTextContent('Enter a number');
    expect(m.calls).toEqual([]);
  });

  it('a When alone is nothing yet: it asks for a text or a colour', async () => {
    const m = mount(undefined);
    await m.user.type(m.when(1), '0{Tab}');
    expect(m.row(1)).not.toHaveTextContent('Give it');
    await m.user.click(document.body);
    expect(m.row(1)).toHaveTextContent('Give it a text or a colour.');
    expect(m.calls).toEqual([]);
  });

  it('Alt and the arrows move the row, the focus with it', async () => {
    const m = mount([DOWN, UP]);
    m.show(2).focus();
    await m.user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(m.last()).toEqual([UP, DOWN]);
    expect(m.show(1)).toHaveFocus();
    expect(m.show(1)).toHaveValue('UP');
    expect(screen.getByText('Mapping moved to 1 of 2')).toBeInTheDocument();
    // At the end, and in the colours, where the arrows alone choose.
    await m.user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(m.calls).toHaveLength(1);
    await m.user.keyboard('{Tab}{Alt>}{ArrowDown}{/Alt}');
    expect(m.last()).toEqual([DOWN, UP]);
    expect(within(m.row(2)).getByRole('radio', { name: 'OK' })).toHaveFocus();
  });

  it('the menu duplicates and removes; Undo stands in the place of what is gone', async () => {
    const m = mount([DOWN, UP]);
    const undo = (): HTMLElement => screen.getByRole('button', { name: 'Undo' });
    const button = (n: number): HTMLElement =>
      screen.getByRole('button', { name: `Mapping ${String(n)} menu` });
    /** The focus comes a frame after the menu has gone, to `to`, and would close one that is opened before. */
    const menu = async (n: number, item: string, to: () => HTMLElement): Promise<void> => {
      await m.user.click(button(n));
      await m.user.click(await screen.findByRole('menuitem', { name: item }));
      await waitFor(() => {
        expect(screen.queryByRole('menu')).toBeNull();
        expect(to()).toHaveFocus();
      });
    };
    await menu(1, 'Duplicate', () => m.when(2));
    expect(m.last()).toEqual([DOWN, DOWN, UP]);
    expect(m.row(2)).toHaveTextContent('Row 1 already takes this.');
    await menu(2, 'Remove', undo);
    expect(m.last()).toEqual([DOWN, UP]);
    expect(screen.getByText('Removed the mapping of 0')).toBeInTheDocument();
    await m.user.keyboard('{Enter}');
    expect(m.last()).toEqual([DOWN, DOWN, UP]);
    await focused(button(2));
    await menu(2, 'Move down', () => button(3));
    expect(m.last()).toEqual([DOWN, UP, DOWN]);
    for (const n of [3, 2, 1]) await menu(n, 'Remove', undo);
    expect(m.last()).toBeUndefined();
  });

  it('a menu that is opened before the focus comes stays open', async () => {
    const m = mount([DOWN, UP]);
    const waiting: FrameRequestCallback[] = [];
    await m.user.click(screen.getByRole('button', { name: 'Mapping 1 menu' }));
    const item = await screen.findByRole('menuitem', { name: 'Duplicate' });
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((f) => {
      waiting.push(f);
      return waiting.length;
    });
    try {
      await m.user.click(item);
      await waitFor(() => {
        expect(screen.queryByRole('menu')).toBeNull();
      });
      frame.mockRestore();
      await m.user.click(screen.getByRole('button', { name: 'Mapping 3 menu' }));
      const opened = await screen.findByRole('menu');
      act(() => {
        for (const f of waiting) f(0);
      });
      await act(async () => {
        await new Promise((done) => setTimeout(done, 30));
      });
      expect(opened).toBeInTheDocument();
      expect(opened.contains(document.activeElement)).toBe(true);
    } finally {
      frame.mockRestore();
    }
  });

  it('Up / down: both at once, on an empty list only', async () => {
    const m = mount(undefined);
    await m.user.click(screen.getByRole('button', { name: /^Up \/ down/ }));
    expect(m.calls).toEqual([[UP, DOWN]]);
    expect(screen.queryByRole('button', { name: /^Up \/ down/ })).toBeNull();
    expect(m.show(1)).toHaveFocus();
  });

  it('a value of now makes a row of the full number; one that is mapped goes to its row', async () => {
    const m = mount([UP], {
      now: [
        { value: 0.99999, n: 12 },
        { value: 1, n: 3 },
      ],
      reads: { unit: { kind: 'percentunit' }, decimals: null, noValue: null },
    });
    const chip = screen.getByRole('button', { name: '0.99999, 12 times: add a mapping' });
    expect(chip).toHaveTextContent('0.99999');
    await m.user.click(chip);
    await focused(m.show(2));
    expect(m.when(2)).toHaveValue('0.99999');
    await m.user.keyboard('Nearly');
    expect(m.last()).toEqual([UP, { match: { kind: 'value', value: 0.99999 }, text: 'Nearly' }]);
    expect(m.row(2)).toHaveTextContent('0.99999 is 100 %');
    await m.user.click(screen.getByRole('button', { name: '1, 3 times: shows UP, OK' }));
    await focused(m.show(1));
  });

  it('a label’s text as it has to be typed', async () => {
    const m = mount(undefined, {
      kind: 'table',
      at: 'column',
      holds: 'texts',
      now: [
        { value: '', n: 2 },
        { value: '5 to 1', n: 1 },
        { value: '200', n: 1 },
      ],
    });
    await m.user.click(screen.getByRole('button', { name: /^"5 to 1"/ }));
    expect(m.when(1)).toHaveValue('"5 to 1"');
    await m.user.click(screen.getByRole('button', { name: /^200/ }));
    expect(m.when(1)).toHaveValue('200');
    await m.user.click(screen.getByRole('button', { name: /^""/ }));
    await focused(m.show(1));
    await m.user.keyboard('none');
    expect(m.last()).toEqual([{ match: { kind: 'text', text: '' }, text: 'none' }]);
    expect(m.row(1)).toHaveTextContent('An empty cell');
  });
});

describe('what it says', () => {
  const says = (list: readonly FieldMapping[], o?: Partial<MappingsFieldProps>): string => {
    mount(list, o);
    const text = document.body.textContent;
    cleanup();
    return text;
  };

  it('healthy over thresholds, a mean between two values, a hole between ranges', () => {
    const at = (value: number) => ({
      direction: 'below' as const,
      steps: [{ value, state: 'failing' as const, label: '' }],
    });
    const thresholds = [at(0)];
    const healthy = 'Thresholds call 0 failing. This row shows it as healthy.';
    const ok = { ...DOWN, colour: state('ok') };
    expect(says([ok], { thresholds })).toContain(healthy);
    expect(says([DOWN], { thresholds })).not.toContain('Thresholds call');
    // One field's own thresholds are enough (T28-003).
    expect(says([ok], { thresholds: [at(-5), at(0)] })).toContain(healthy);
    expect(says([ok], { thresholds: [at(-5)] })).not.toContain('Thresholds call');
    const mean =
      'The panel shows the mean. A value between 0 and 1 is in no row and shows as a number.';
    expect(says([UP, DOWN], { mean: true })).toContain(mean);
    expect(says([UP, DOWN])).not.toContain('The panel shows');
    expect(says([range(1, 5), range(6, 10)])).toContain('Nothing takes values between 5 and 6.');
    expect(says([range(1, 5), range(5, 10)])).not.toContain('Nothing takes');
  });

  it('where colours don’t show', () => {
    expect(says([UP], { kind: 'line' })).toContain('Colours don’t show on a time chart.');
    expect(says([UP], { kind: 'gauge' })).toContain('A gauge shows states only');
    expect(says([UP])).not.toMatch(/Colours|states only/);
    mount([UP], { kind: 'gauge' });
    for (const [name, off] of [
      ['Blue', true],
      ['Failing', false],
    ] as const) {
      const radio = screen.getByRole('radio', { name });
      if (off) expect(radio).toBeDisabled();
      else expect(radio).toBeEnabled();
    }
  });

  it('on a table, for all columns, what goes for which', () => {
    const o = { kind: 'table', holds: 'both' } as const;
    expect(says([], o)).toContain('Numbers and ranges are for the columns of numbers');
    expect(says([], { ...o, at: 'column' })).not.toContain('columns of numbers');
    // A number takes no label there, so a text after it is reached.
    const two: FieldMapping[] = [
      { match: { kind: 'value', value: 200 }, text: 'a' },
      { match: { kind: 'text', text: '200' }, text: 'b' },
    ];
    expect(says(two, o)).not.toContain('already takes');
    expect(says(two, { ...o, at: 'column' })).toContain('Row 1 already takes this.');
  });

  it('what a newer version set is kept beside the others', async () => {
    const newer = { match: { kind: 'glob', glob: 'a*' }, text: 'A' } as unknown as FieldMapping;
    const m = mount([newer, UP]);
    expect(m.row(1)).toHaveTextContent('A newer version set this mapping');
    await m.user.type(m.show(2), '!');
    expect(m.last()?.[0]).toBe(newer);
    expect(m.last()?.[1]?.text).toBe('UP!');
  });

  it('32 are the most', async () => {
    const many = Array.from({ length: 31 }, (_, value) => ({
      ...DOWN,
      match: { kind: 'value' as const, value },
    }));
    const m = mount(many);
    await waitFor(() => {
      expect(m.rows()).toHaveLength(32);
    });
    expect(document.body).not.toHaveTextContent('Up to 32');
    await m.user.type(m.when(32), '99');
    await m.user.type(m.show(32), 'x');
    expect(m.last()).toHaveLength(32);
    expect(m.rows()).toHaveLength(32);
    expect(screen.getByText('Up to 32 mappings')).toBeInTheDocument();
  });

  it('an override: what applies until it has its own, and none at all', async () => {
    const m = mount(undefined, { at: 'card', inherited: true });
    expect(document.body).toHaveTextContent('The first one you add replaces them all.');
    await m.user.click(screen.getByRole('button', { name: 'None here' }));
    expect(m.last()).toEqual([]);
    expect(document.body).toHaveTextContent('None here: the values show as they are.');
    await m.user.type(m.when(1), '0');
    await m.user.type(m.show(1), 'x');
    await m.user.click(screen.getByRole('button', { name: 'Mapping 1 menu' }));
    await m.user.click(await screen.findByRole('menuitem', { name: 'Remove' }));
    // An emptied list is what it looks like: it doesn't bring the others back.
    expect(m.last()).toEqual([]);
  });

  const values = (n: number): FieldMapping[] =>
    Array.from({ length: n }, (_, value) => ({ ...DOWN, match: { kind: 'value', value } }));
  const act = async (m: ReturnType<typeof mount>, n: number, item: string): Promise<void> => {
    await m.user.click(screen.getByRole('button', { name: `Mapping ${String(n)} menu` }));
    await m.user.click(await screen.findByRole('menuitem', { name: item }));
    await waitFor(() => {
      expect(screen.queryByRole('menu')).toBeNull();
    });
  };

  it('32, one removed and brought back: no 33rd, and every row still stores', async () => {
    const m = mount(values(32));
    await waitFor(() => {
      expect(m.rows()).toHaveLength(32);
    });
    await act(m, 1, 'Remove');
    await m.user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(m.rows()).toHaveLength(32);
    await m.user.type(m.show(1), '!');
    expect(m.last()?.[0]?.text).toBe('DOWN!');
    expect(m.last()).toHaveLength(32);
  });

  it('31, one doubled with another half typed: it waits, and says why', async () => {
    const m = mount(values(31));
    await waitFor(() => {
      expect(m.rows()).toHaveLength(32);
    });
    await m.user.type(m.when(32), '99');
    await act(m, 1, 'Duplicate');
    expect(m.last()).toHaveLength(32);
    await m.user.type(m.show(33), 'x');
    expect(m.last()).toHaveLength(32);
    expect(m.row(33)).toHaveTextContent('There are 32 mappings already. Remove one to store this.');
    await act(m, 1, 'Remove');
    expect(m.last()).toHaveLength(32);
    expect(m.last()?.at(-1)?.text).toBe('x');
  });

  it('a column of texts: a range is refused with a way out, and the hint has none', async () => {
    const o = { kind: 'table', at: 'column', holds: 'texts' } as const;
    const m = mount(undefined, o);
    await m.user.type(m.when(1), '5-10{Enter}');
    expect(m.row(1)).toHaveTextContent(
      'A range takes no text. Write "5-10" in quotes for this text, or a pattern such as /5\\d\\d/.',
    );
    await m.user.clear(m.when(1));
    await m.user.type(m.when(1), '007{Enter}seven');
    expect(m.last()).toEqual([{ match: { kind: 'text', text: '007' }, text: 'seven' }]);
    expect(m.row(1)).toHaveTextContent('The text 007');
    cleanup();
    mount([{ match: { kind: 'range', gte: 500 }, text: 'x' }], o);
    expect(document.body).toHaveTextContent('This column has texts. A range takes nothing here.');
  });

  it('zeros in front of a number: refused where numbers count, with what to write', async () => {
    const m = mount(undefined);
    await m.user.type(m.when(1), '007{Enter}');
    expect(m.row(1)).toHaveTextContent('Write the number without zeros in front: 7.');
    cleanup();
    const both = mount(undefined, { kind: 'table', holds: 'both' });
    await both.user.type(both.when(1), '007{Enter}');
    expect(both.row(1)).toHaveTextContent('without zeros in front: 7. For the text, "007".');
  });

  it('what may have been a number and was taken for a text is shown as one', async () => {
    const m = mount(undefined, { kind: 'table', holds: 'both' });
    await m.user.type(m.when(1), '1,5{Enter}');
    expect(m.row(1)).toHaveTextContent('The text 1,5');
  });

  it('200 and "200" on one card are two values of now', () => {
    mount(undefined, {
      kind: 'table',
      at: 'card',
      holds: 'both',
      now: [
        { value: 200, n: 2 },
        { value: '200', n: 1 },
      ],
    });
    expect(screen.getByRole('button', { name: '200, 2 times: add a mapping' })).toBeVisible();
    expect(screen.getByRole('button', { name: '"200", 1 times: add a mapping' })).toBeVisible();
  });

  it('a refused save is said at its row; a reader can’t edit', () => {
    mount([UP, DOWN], {
      errorAt: (s) => (s === '/1/text' ? 'This value mapping is not valid' : null),
      readOnly: true,
    });
    const rows = screen.getAllByRole('group');
    expect(rows[0]).not.toHaveTextContent('not valid');
    expect(rows[1]).toHaveTextContent('This value mapping is not valid');
    for (const el of screen.getAllByRole('textbox')) expect(el).toBeDisabled();
  });

  it('a row that has become valid while it waits says so, and Enter stores it', async () => {
    const full = values(32);
    const m = mount(full.slice(1));
    await waitFor(() => {
      expect(m.rows()).toHaveLength(32);
    });
    await m.user.type(m.when(32), '99');
    await act(m, 1, 'Duplicate');
    await m.user.type(m.show(33), 'x');
    m.outside(full.slice(2));
    await waitFor(() => {
      expect(m.rows()).toHaveLength(31);
    });
    expect(m.row(31)).toHaveTextContent('Not stored yet. Press Enter to store it.');
    m.show(31).focus();
    await m.user.keyboard('{Enter}');
    expect(m.last()).toHaveLength(31);
    expect(m.last()?.at(-1)?.text).toBe('x');
  });

  it('a change from outside is taken over', async () => {
    const m = mount([UP]);
    m.outside([DOWN]);
    await waitFor(() => {
      expect(m.show(1)).toHaveValue('DOWN');
    });
  });
});
