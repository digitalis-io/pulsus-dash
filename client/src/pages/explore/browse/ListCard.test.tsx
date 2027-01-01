// unit:list-card: a card's list in each of its states, what is chosen on top, and what was typed at the foot (SRF-091, T09-026).
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Chosen } from './chosen';
import { ListCard, type CardItem, type CardView, type ListCardProps } from './ListCard';
import { TrayRow } from './TrayRow';

afterEach(cleanup);
const nothing = () => undefined;

const view = (state: CardView['state'], more: Partial<CardView> = {}): CardView => ({
  ...{ rows: [], state, isAnswered: state !== 'reading', total: null, minFind: 1 as const },
  ...{ hasMore: false, more: vi.fn(), retry: vi.fn() },
  ...more,
});
const itemsOf = (names: readonly string[]): readonly CardItem<string>[] =>
  names.map((row) => ({ is: 'row', key: row, row }));
const chosen = (more: Partial<Chosen> = {}): Chosen => ({
  ...{ key: 'k', label: 'host', how: 'is', values: ['a1'], not: false, canTurn: true },
  ...{ onTurn: vi.fn(), onOut: vi.fn() },
  ...more,
});

function draw(names: readonly string[], o: Partial<ListCardProps<string>> = {}) {
  const onTake = vi.fn();
  const onChange = vi.fn();
  const props = (more: Partial<ListCardProps<string>>): ListCardProps<string> => ({
    kind: 'value',
    name: 'Values',
    view: view('all', { rows: names }),
    items: itemsOf(names),
    row: (x, tab) => (
      <TrayRow tab={tab} label={x} onPress={() => onTake(x) as undefined}>
        {x}
      </TrayRow>
    ),
    onTake,
    says: { none: 'Nothing has it.', nothing: 'Empty.', failed: 'Not read.' },
    ...o,
    ...more,
    search: {
      value: '',
      onChange,
      label: 'Find',
      placeholder: '',
      all: '',
      ...more.search,
      ...o.search,
    },
  });
  const { rerender } = render(<ListCard {...props({})} />);
  return {
    onTake,
    onChange,
    again: (more: Partial<ListCardProps<string>>) => {
      rerender(<ListCard {...props(more)} />);
    },
  };
}
const typed = (value: string, all = '') => ({
  ...{ value, all, onChange: nothing, label: 'Find', placeholder: '' },
});
const card = () => screen.getByRole('region', { name: 'Values' });
const button = (name: string | RegExp) => within(card()).getByRole('button', { name });

describe('unit:list-card states', () => {
  it.each([
    ['some', 'There are more than these. Type to find others.'],
    ['many', 'Over 1,000 values. Type 3 letters to find one.'],
    ['slow', 'The source didn’t answer in time, so there may be others.'],
    ['refused', 'Too much for the source.'],
    ['busy', 'The source is busy. It is asked again by itself.'],
    ['failed', 'The next ones couldn’t be read.'],
  ] as const)('%s: says so beside the rows that are known', (state, want) => {
    draw(['a1'], { view: view(state, { rows: ['a1'] }) });
    expect(card()).toHaveTextContent(want);
    expect(button('a1')).toBeInTheDocument();
  });
  it('slow and failed: a person asks again', () => {
    const slow = view('slow');
    draw(['a1'], { view: slow });
    fireEvent.click(button('Try again'));
    expect(slow.retry).toHaveBeenCalledOnce();
  });
  it('reading, nothing at all, nothing with the words, and not read', () => {
    const c = draw([], { view: view('reading') });
    expect(card().querySelector('[data-waiting]')).not.toBeNull();
    c.again({ view: view('none') });
    expect(card()).toHaveTextContent('Empty.');
    c.again({ view: view('failed') });
    expect(card()).toHaveTextContent('Not read.');
    expect(button('Try again')).toBeInTheDocument();
  });
  it('the words of the search over all columns count too, and its own field is off', () => {
    draw([], { view: view('none'), search: typed('', 'zz') });
    expect(card()).toHaveTextContent('Nothing has it.');
    expect(within(card()).getByRole('textbox')).toBeDisabled();
  });
  it('further rows are asked for near the end, and how many there are is unknown', () => {
    const v = view('all', { rows: ['a1'], hasMore: true });
    draw(['a1'], { view: v });
    expect(v.more).toHaveBeenCalled();
    expect(within(card()).getByRole('grid')).toHaveAttribute('aria-rowcount', '-1');
  });
  it('Enter takes the first that was found, once the source has answered', () => {
    const c = draw(['a1', 'a2'], { view: view('reading'), search: typed('a') });
    fireEvent.keyDown(within(card()).getByRole('textbox'), { key: 'Enter' });
    expect(c.onTake).not.toHaveBeenCalled();
    act(() => {
      c.again({ view: view('all') });
    });
    expect(c.onTake).toHaveBeenCalledWith('a1');
  });
});

describe('unit:list-card what was typed', () => {
  const names = Array.from({ length: 40 }, (_, i) => `u-${String(i)}`);
  it('of 40 hits: the three ways are at the foot, outside of what scrolls', () => {
    const onWay = vi.fn();
    draw(names, { search: typed(' u-4 '), onWay });
    for (const [how, name] of [
      ['is', 'is u-4'],
      ['starts', 'starts with u-4'],
      ['contains', 'contains u-4'],
    ] as const) {
      const el = button(name);
      expect(el.closest('[data-scroll-fade]')).toBeNull();
      fireEvent.click(el);
      expect(onWay).toHaveBeenLastCalledWith(how, 'u-4');
    }
  });
  it('without words, or where there is no label for them, they aren’t there', () => {
    const c = draw(names, { onWay: vi.fn() });
    expect(within(card()).queryByRole('button', { name: /^contains/ })).toBeNull();
    c.again({ search: typed('u'), onWay: null });
    expect(within(card()).queryByRole('button', { name: /^contains/ })).toBeNull();
  });
  it('a label with very many values isn’t looked in before that is pressed', () => {
    const onLook = vi.fn();
    draw([], {
      ...{ view: view('none'), search: typed('', 'u-4') },
      lookIn: { labels: ['user_id'], onLook },
    });
    fireEvent.click(button('Look in user_id for u-4'));
    expect(onLook).toHaveBeenCalledWith('user_id', 'u-4');
  });
  it('the arrows reach the foot', () => {
    draw(['u-4'], { search: typed('u-4'), onWay: vi.fn() });
    const first = button('u-4');
    first.focus();
    fireEvent.keyDown(first, { key: 'End' });
    expect(button('contains u-4')).toHaveFocus();
  });
});

describe('unit:list-card what is chosen', () => {
  it('has its label, a switch of two buttons, its value and ×', () => {
    const c = chosen();
    draw(['a1'], { chosen: [c] });
    expect(within(card()).getAllByRole('row')[0]).toHaveTextContent('host is a1');
    expect(button('is')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(button('is'));
    expect(c.onTurn).not.toHaveBeenCalled();
    fireEvent.click(button('is not'));
    expect(c.onTurn).toHaveBeenCalledOnce();
    fireEvent.click(button('Take out: host is a1'));
    expect(c.onOut).toHaveBeenCalledOnce();
  });
  it('by the keys: x turns it, Delete takes it out', () => {
    const c = chosen();
    draw(['a1'], { chosen: [c] });
    const main = button('host is a1');
    main.focus();
    fireEvent.keyDown(main, { key: 'x' });
    fireEvent.keyDown(main, { key: 'Delete' });
    expect([c.onTurn, c.onOut].map((f) => vi.mocked(f as () => void).mock.calls.length)).toEqual([
      1, 1,
    ]);
  });
  it('one of several values goes by itself', () => {
    const onValueOut = vi.fn();
    draw([], { chosen: [chosen({ values: ['a1', 'a2'], onValueOut })] });
    fireEvent.click(button('Take out only a2'));
    expect(onValueOut).toHaveBeenCalledWith('a2');
  });
  it('of very many values the first are drawn, and the others on a press', () => {
    const values = Array.from({ length: 60 }, (_, i) => `v${String(i)}`);
    draw([], { chosen: [chosen({ values, onValueOut: vi.fn() })] });
    const shown = () => within(card()).getAllByRole('button', { name: /^Take out only/ }).length;
    expect(shown()).toBeLessThan(10);
    fireEvent.click(button(/ more$/));
    expect(shown()).toBe(60);
  });
  it('what can’t be turned says why, and what is by hand has no switch', () => {
    const c = chosen({ canTurn: 'Two sides.' });
    const edit = vi.fn();
    const hand = chosen({ key: 'h', how: 'hand', values: ['a b'], onOut: null, onEdit: edit });
    draw([], { chosen: [c, hand] });
    expect(button('is not')).toHaveAttribute('aria-disabled', 'true');
    expect(button('is not')).toHaveAttribute('data-tip', 'Two sides.');
    fireEvent.click(button('is not'));
    expect(c.onTurn).not.toHaveBeenCalled();
    expect(within(card()).queryByRole('button', { name: /^Take out: .*hand/ })).toBeNull();
    fireEvent.click(button(/^Change: host written by hand/));
    expect(edit).toHaveBeenCalledOnce();
  });
  it('over and under, a group, words in the line, and what the page has set', () => {
    draw([], {
      chosen: [
        chosen({ key: '1', label: 'took', how: 'over', values: ['500 ms'] }),
        chosen({ key: '2', label: 'region', how: 'group', values: [] }),
        chosen({ key: '3', label: null, how: 'contains', not: true, values: ['timeout'] }),
        chosen({ key: '4', label: 'edge', forYou: true }),
      ],
    });
    const rows = within(card()).getAllByRole('row');
    expect(button('over')).toHaveAttribute('aria-pressed', 'true');
    expect(rows[1]).toHaveTextContent('Group byregion');
    expect(button('doesn’t contain')).toHaveAttribute('aria-pressed', 'true');
    expect(rows[3]).toHaveTextContent('set for you');
  });
  it('the list scrolls by as much as grows on top of it, so no row goes from under the pointer', () => {
    const names = Array.from({ length: 40 }, (_, i) => `u-${String(i)}`);
    const tall = vi
      .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.dataset['pinned'] === undefined ? 0 : 36 * this.childElementCount;
      });
    const c = draw(names);
    const list = () => card().querySelector('[data-scroll-fade]');
    fireEvent.pointerDown(button('u-2'));
    c.again({ chosen: [chosen()] });
    expect(list()?.scrollTop).toBe(36);
    c.again({ chosen: [] });
    expect(list()?.scrollTop).toBe(0);
    tall.mockRestore();
  });
});
