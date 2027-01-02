// unit:log-line-texts (SRF-081, T09-029): texts in the lines on the log page as chips, and the one row that is open, without a word of its language.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import {
  answer,
  box,
  lines,
  newText,
  open,
  press,
  queryOf,
  undoKey,
} from '../../test/logPageSteps';
import { flush, installLogsLayout, logsUrl, setDraft, textbox } from '../../test/logsPageKit';

vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

const Q = '{app="a"}';

let restoreLayout: () => void = () => undefined;
beforeEach(() => {
  localStorage.clear();
  installResizeObserver();
  restoreLayout = installLogsLayout();
});
afterEach(() => {
  restoreLayout();
  vi.unstubAllGlobals();
});

const rows = () => [...document.querySelectorAll<HTMLElement>('[data-line]')];
const row = (k: number) => {
  const r = rows()[k];
  if (r === undefined) throw new Error(`no row ${String(k)}`);
  return r;
};
const fields = (k = 0) => within(row(k)).getAllByRole<HTMLInputElement>('textbox');
const field = (k = 0, n = 0) => {
  const f = fields(k)[n];
  if (f === undefined) throw new Error('no field');
  return f;
};
const write = (text: string, k = 0, n = 0) => {
  fireEvent.change(field(k, n), { target: { value: text } });
};
const key = async (name: string, k = 0, n = 0) => {
  fireEvent.keyDown(field(k, n), { key: name });
  await flush();
};
const add = async () => {
  act(() => {
    newText().focus();
  });
  await flush();
};
const choose = async (name: string, k = 0) => {
  await userEvent.click(within(row(k)).getByRole('button', { name: /What to look for/ }));
  await userEvent.click(screen.getByRole('option', { name }));
  await flush();
};
const note = (k = 0) => row(k).querySelector('p')?.textContent;
const chip = (words: string) => screen.getByRole('button', { name: `Change “${words}”` });
/** A press as a pointer's: down, the focus, up. */
const openChip = async (words: string) => {
  await userEvent.click(chip(words));
  await flush();
};
const isEmptyRow = () => {
  expect(rows()).toHaveLength(1);
  expect(row(0)).toHaveAttribute('data-blank');
};

describe('unit:log-line-texts', () => {
  it('an empty row is always there: it changes nothing, is no fault and follows what was written', async () => {
    const s = await open(Q);
    expect(rows()).toHaveLength(1);
    expect(newText()).toHaveValue('');
    await add();
    await key('Enter');
    act(() => {
      textbox().focus();
    });
    await flush();
    expect(queryOf(s)).toBe(Q);
    expect(note()).toBe('');
    expect(field()).toBeValid();
    expect(within(row(0)).queryByRole('button', { name: /^Remove/ })).toBeNull();
    await choose('doesn’t contain');
    expect(queryOf(s)).toBe(Q);
    await add();
    write('a');
    await key('Enter');
    expect(queryOf(s)).toBe(`${Q} != "a"`);
    expect(lines()).toEqual(['doesn’t contain a']);
    isEmptyRow();
    expect(newText()).toHaveFocus();
    expect(newText()).toHaveValue('');
    // What is typed and doesn't run yet stays as it is when a chip goes.
    write('kept');
    await press('Remove “doesn’t contain a”');
    expect(field()).toHaveValue('kept');
  });

  it('one after the other: each folds, one row stays, and the focus is in it', async () => {
    const s = await open(Q);
    await add();
    for (const text of ['a', 'b', 'c', 'd']) {
      write(text);
      await key('Enter');
      isEmptyRow();
      expect(newText()).toHaveFocus();
    }
    expect(queryOf(s)).toBe(`${Q} |= "a" |= "b" |= "c" |= "d"`);
    expect(lines()).toEqual(['contains a', 'contains b', 'contains c', 'contains d']);
  });

  it('more than three rows that can’t be folded scroll by themselves, with the empty one', async () => {
    const all = () => screen.getByRole('group', { name: 'Text in the lines' });
    await open(`${Q} |~ "(" |~ "["`);
    expect(rows()).toHaveLength(3);
    expect(all()).not.toHaveAttribute('data-many');
    cleanup();
    await open(`${Q} |~ "(" |~ "[" |~ "*" |= "fine"`);
    expect(rows()).toHaveLength(4);
    expect(all()).toHaveAttribute('data-many');
  });

  it('a new row is written, chosen otherwise and gets another text, each one step of Undo', async () => {
    const s = await open(Q);
    await add();
    expect(field()).toHaveFocus();
    expect(queryOf(s)).toBe(Q);
    write('timeout');
    expect(queryOf(s)).toBe(Q);
    await key('Enter');
    expect(queryOf(s)).toBe(`${Q} |= "timeout"`);
    await openChip('contains timeout');
    expect(rows()).toHaveLength(1);
    expect(field()).toHaveFocus();
    expect(field().selectionStart).toBe('timeout'.length);
    await press('Or another one', row(0));
    expect(field(0, 1)).toHaveFocus();
    write('refused', 0, 1);
    await key('Enter', 0, 1);
    expect(queryOf(s)).toBe(`${Q} |= "timeout" or "refused"`);
    expect(lines()).toEqual(['contains any of timeout, refused']);
    expect(chip('contains any of timeout, refused')).toHaveFocus();
    isEmptyRow();
    await openChip('contains any of timeout, refused');
    await choose('contains none of');
    expect(queryOf(s)).toBe(`${Q} != "timeout" or "refused"`);
    // A choice runs at once, and the row stays for the next one.
    await press('Aa, capitals count', row(0));
    expect(queryOf(s)).toBe(`${Q} !~ "(?i)timeout" or "(?i)refused"`);
    expect(lines()).toEqual(['contains none of timeout, refused any case']);
    await choose('matches none of');
    // It reads like the texts, and was chosen as a pattern.
    expect(lines()).toEqual(['matches none of timeout, refused any case']);
    for (const text of ['!= "timeout" or "refused"', '|= "timeout" or "refused"', '|= "timeout"']) {
      await undoKey();
      expect(queryOf(s)).toBe(`${Q} ${text}`);
    }
    expect(lines()).toEqual(['contains timeout']);
  });

  it('what was typed goes along with a choice, and runs on leaving the row', async () => {
    const s = await open(`${Q} |= "a"`);
    await openChip('contains a');
    write('10.0.0.0/8');
    await choose('has no IP address');
    expect(queryOf(s)).toBe(`${Q} != ip("10.0.0.0/8")`);
    write(' 10.0.0.1 - 10.0.0.9 ');
    act(() => {
      textbox().focus();
    });
    await flush();
    expect(queryOf(s)).toBe(`${Q} != ip("10.0.0.1-10.0.0.9")`);
    expect(lines()).toEqual(['has no IP address 10.0.0.1-10.0.0.9']);
    isEmptyRow();
  });

  it('a choice in the empty row runs what is typed, and Enter goes on to the next', async () => {
    const s = await open(Q);
    await add();
    write('a');
    await choose('doesn’t contain');
    expect(queryOf(s)).toBe(`${Q} != "a"`);
    expect(field()).toHaveValue('a');
    act(() => {
      field().focus();
    });
    await key('Enter');
    isEmptyRow();
    expect(newText()).toHaveFocus();
  });

  it('the size of letters is remembered for the next row', async () => {
    const s = await open(`${Q} |= "a"`);
    await openChip('contains a');
    await press('Aa, capitals count', row(0));
    expect(queryOf(s)).toBe(`${Q} |~ "(?i)a"`);
    await key('Enter');
    await add();
    write('b');
    await key('Enter');
    expect(queryOf(s)).toBe(`${Q} |~ "(?i)a" |~ "(?i)b"`);
  });

  it('what is wrong is said at its field and never sent; Escape brings back what ran', async () => {
    const s = await open(`${Q} |= "x" |~ "took"`);
    await openChip('matches the pattern took');
    write('took (\\d+ms');
    expect(note()).toBe('A bracket isn’t closed. Not run.');
    expect(field()).toBeInvalid();
    expect(field()).toHaveAccessibleDescription('A bracket isn’t closed. Not run.');
    await key('Enter');
    act(() => {
      textbox().focus();
    });
    await flush();
    // It isn't folded, and the chip says what the query has.
    expect(field()).toHaveValue('took (\\d+ms');
    expect(lines()).toEqual(['contains x', 'matches the pattern took']);
    expect(queryOf(s)).toBe(`${Q} |= "x" |~ "took"`);
    // Another chip goes, and what was typed is still there.
    await press('Remove “contains x”');
    expect(queryOf(s)).toBe(`${Q} |~ "took"`);
    expect(field(0)).toHaveValue('took (\\d+ms');
    await key('Escape');
    isEmptyRow();
    expect(chip('matches the pattern took')).toHaveFocus();
    await openChip('matches the pattern took');
    expect(field()).toHaveValue('took');
    expect(note()).toBe('');
    write('');
    await key('Enter');
    expect(note()).toBe('Write what to look for. Not run.');
    expect(queryOf(s)).toBe(`${Q} |~ "took"`);
  });

  it('a row with a fault stays beside the one that is opened next', async () => {
    const s = await open(`${Q} |= "x" |~ "took"`);
    await openChip('matches the pattern took');
    write('took (');
    await openChip('contains x');
    expect(rows().map((_, k) => field(k).value)).toEqual(['x', 'took (']);
    await key('Escape');
    expect(rows().map((_, k) => field(k).value)).toEqual(['took (', '']);
    write('took');
    await key('Enter');
    isEmptyRow();
    expect(queryOf(s)).toBe(`${Q} |= "x" |~ "took"`);
  });

  it('what is wrong in the empty row is there again when the chip that was opened is folded', async () => {
    const s = await open(`${Q} |= "x"`);
    await add();
    await choose('matches the pattern');
    write('(');
    await openChip('contains x');
    expect(rows()).toHaveLength(1);
    expect(field()).toHaveValue('x');
    await key('Escape');
    expect(rows()).toHaveLength(1);
    expect(field()).toHaveValue('(');
    expect(queryOf(s)).toBe(`${Q} |= "x"`);
  });

  it('a field left empty is no text, and Backspace takes it away', async () => {
    const s = await open(`${Q} |= "a" or "b"`);
    await openChip('contains any of a, b');
    write('');
    await key('Enter');
    expect(queryOf(s)).toBe(`${Q} |= "b"`);
    await openChip('contains b');
    await press('Or another one', row(0));
    await key('Backspace', 0, 1);
    expect(fields()).toHaveLength(1);
    expect(field()).toHaveFocus();
  });

  it('× by keys goes on to the next chip, by pointer leaves the focus; a row that never ran goes without a step', async () => {
    const s = await open(`${Q} |= "a" != "b" |= "c"`);
    act(() => {
      screen.getByRole('button', { name: 'Remove “contains a”' }).focus();
    });
    await userEvent.keyboard('{Enter}');
    await flush();
    expect(queryOf(s)).toBe(`${Q} != "b" |= "c"`);
    expect(document.activeElement).toHaveAccessibleName('Remove “doesn’t contain b”');
    await userEvent.click(screen.getByRole('button', { name: 'Remove “contains c”' }));
    await flush();
    expect(document.body).toHaveFocus();
    await add();
    write('never');
    await press('Remove this text');
    expect(lines()).toEqual(['doesn’t contain b']);
    expect(queryOf(s)).toBe(`${Q} != "b"`);
    expect(document.activeElement).toHaveAttribute('data-line-new');
    act(() => {
      chip('doesn’t contain b').focus();
    });
    await userEvent.keyboard('{Delete}');
    await flush();
    expect(queryOf(s)).toBe(Q);
    expect(newText()).toHaveFocus();
  });

  it('of two alike the one that is taken out goes, and the other lives on with what was typed', async () => {
    for (const k of [0, 1]) {
      const s = await open(`${Q} |= "a" |= "a"`);
      const at = (name: string, n: number) => {
        const b = screen.getAllByRole('button', { name })[n];
        if (b === undefined) throw new Error('no chip');
        return b;
      };
      await userEvent.click(at('Change “contains a”', 1 - k));
      // It can't run, and so is there when the other one goes.
      await choose('matches the pattern');
      write('(');
      await userEvent.click(at('Remove “contains a”', 0));
      await flush();
      expect(lines()).toHaveLength(1);
      expect(field()).toHaveValue('(');
      write('kept');
      await key('Enter');
      expect(queryOf(s)).toBe(`${Q} |~ "kept"`);
      await openChip('matches the pattern kept');
      await choose('doesn’t contain');
      expect(queryOf(s)).toBe(`${Q} != "kept"`);
      await press('Aa, capitals count', row(0));
      expect(queryOf(s)).toBe(`${Q} !~ "(?i)kept"`);
      cleanup();
    }
  });

  it('nothing to look for is said and never sent, also as an address or of several', async () => {
    const s = await open(`${Q} |= ""`);
    await openChip('contains ""');
    await choose('has an IP address');
    expect(queryOf(s)).toBe(`${Q} |= ""`);
    expect(note()).toBe('Write what to look for. Not run.');
    cleanup();
    const t = await open(`${Q} |= "a" or "b"`);
    await openChip('contains any of a, b');
    write('', 0, 0);
    write('', 0, 1);
    await key('Enter');
    expect(queryOf(t)).toBe(`${Q} |= "a" or "b"`);
    expect(note()).toBe('Write what to look for. Not run.');
  });

  it('text typed by hand shows as chips, and what no choice says stays as it is written', async () => {
    const s = await open(`${Q} |~ "(?i)a" or "b" | line_format "x" |= "" |> "y"`);
    expect(lines()).toEqual(['|~ "(?i)a" or "b"', 'contains ""', '|> "y"']);
    isEmptyRow();
    const hint = (words: string) => chip(words).closest('[title]')?.getAttribute('title');
    expect(hint('|~ "(?i)a" or "b"')).toContain(
      'Capitals count in some of its texts only. Change it in the text.',
    );
    expect(hint('|~ "(?i)a" or "b"')).not.toContain('changes the line');
    expect(hint('contains ""')).toContain('A stage before this changes the line');
    expect(hint('contains ""')).toContain('Keeps every line.');
    expect(hint('|> "y"')).toContain('The source doesn’t know this sign and refuses the query.');
    await openChip('contains ""');
    expect(within(row(0)).getByText('of the changed line')).toBeInTheDocument();
    expect(note()).toBe('Keeps every line.');
    await openChip('|~ "(?i)a" or "b"');
    expect(rows()).toHaveLength(1);
    expect(note()).toBe('Capitals count in some of its texts only. Change it in the text.');
    expect(within(row(0)).getByRole('button', { name: 'not' })).toHaveFocus();
    await userEvent.click(within(row(0)).getByRole('button', { name: 'not' }));
    await flush();
    expect(queryOf(s)).toContain('!~ "(?i)a" or "b"');
    expect(rows()).toHaveLength(1);
    await userEvent.keyboard('{Escape}');
    await flush();
    isEmptyRow();
    expect(chip('!~ "(?i)a" or "b"')).toHaveFocus();
    await press('Remove “|> "y"”');
    expect(queryOf(s)).toBe(`${Q} !~ "(?i)a" or "b" | line_format "x" |= ""`);
    setDraft(`${Q} != "typed`);
    await flush();
    expect(lines()).toHaveLength(0);
  });

  it('a chip’s own press folds its row; its keys go through all chips and on to the box', async () => {
    await open(`${Q} |= "a" |= "b"`);
    await openChip('contains a');
    expect(chip('contains a')).toHaveAttribute('aria-expanded', 'true');
    expect(chip('contains a')).not.toHaveAttribute('aria-haspopup');
    await openChip('contains a');
    isEmptyRow();
    expect(chip('contains a')).toHaveAttribute('aria-expanded', 'false');
    act(() => {
      chip('contains b').focus();
    });
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    expect(document.activeElement?.closest('[data-log-chips]')).not.toBeNull();
    await userEvent.keyboard('{ArrowRight}{ArrowRight}');
    expect(box()).toHaveFocus();
    await userEvent.keyboard('{Backspace}');
    expect(document.activeElement?.closest('[data-log-chips]')).not.toBeNull();
  });

  it('a chip that is pressed while something is typed takes the press, and what was typed runs', async () => {
    const s = await open(`${Q} |= "a" | json | status="500"`);
    await userEvent.type(newText(), 'typed');
    await userEvent.click(screen.getByRole('button', { name: 'Remove “status is 500”' }));
    await waitFor(() => {
      expect(queryOf(s)).toBe(`${Q} |= "a" |= "typed" | json`);
    });
  });

  it('the chips follow Undo, Back and a link, and a row that was open folds', async () => {
    const s = await open(`${Q} |= "a"`);
    await openChip('contains a');
    write('b');
    await key('Enter');
    expect(lines()).toEqual(['contains b']);
    await undoKey();
    expect(lines()).toEqual(['contains a']);
    await undoKey({ shiftKey: true });
    expect(lines()).toEqual(['contains b']);
    await openChip('contains b');
    await choose('matches the pattern');
    write('(');
    act(() => {
      textbox().focus();
    });
    expect(field()).toHaveValue('(');
    await act(() => s.router.navigate(-1));
    await flush();
    // The step before the choice.
    expect(queryOf(s)).toBe(`${Q} |= "b"`);
    expect(lines()).toEqual(['contains b']);
    isEmptyRow();
    await act(() => s.router.navigate(`${logsUrl(`${Q} != "other"`)}&saved=u1.e1`));
    await flush();
    expect(lines()).toEqual(['doesn’t contain other']);
    isEmptyRow();
  });

  it.each(['a field', 'Aa'])(
    'Escape in %s throws away what was typed and runs nothing, also in a row that stays open',
    async (where) => {
      const from = async () => {
        if (where === 'Aa') {
          act(() => {
            within(row(0)).getByRole('button', { name: 'Aa, capitals count' }).focus();
          });
        }
        await userEvent.keyboard('{Escape}');
        await flush();
      };
      const s = await open(`${Q} |~ "("`);
      await userEvent.click(field());
      write('good');
      await from();
      expect(queryOf(s)).toBe(`${Q} |~ "("`);
      expect(field()).toHaveValue('(');
      expect(chip('matches the pattern (')).toHaveFocus();
      cleanup();

      const t = await open(`${Q} |~ "\\\\y"`, false);
      await t.logs
        .at(-1)
        ?.reject(new ApiError('queryInvalid', 'bad regex: \\y unrecognized escape sequence'));
      await flush();
      await userEvent.click(field());
      write('good');
      await from();
      expect(queryOf(t)).toBe(`${Q} |~ "\\\\y"`);
      expect(field()).toHaveValue('\\y');
      cleanup();

      // A new one that is wrong.
      const u = await open(Q);
      await add();
      await choose('matches the pattern');
      await userEvent.click(field());
      write('(');
      await from();
      expect(queryOf(u)).toBe(Q);
      isEmptyRow();
      expect(newText()).toHaveFocus();
      expect(newText()).toHaveValue('');
    },
  );

  it('without an empty row to go to the focus goes to the one that is open, and comes back from nowhere later', async () => {
    const s = await open(`${Q} |~ "took" |= "x"`);
    await openChip('matches the pattern took');
    write('took (');
    act(() => {
      screen.getByRole('button', { name: 'Remove “contains x”' }).focus();
    });
    await userEvent.keyboard('{Enter}');
    await flush();
    expect(queryOf(s)).toBe(`${Q} |~ "took"`);
    expect(field()).toHaveValue('took (');
    expect(field()).toHaveFocus();
    write('took2');
    act(() => {
      textbox().focus();
    });
    await flush();
    expect(queryOf(s)).toBe(`${Q} |~ "took2"`);
    isEmptyRow();
    expect(textbox()).toHaveFocus();
  });

  it('a chip opens by the first Enter, also after a press on another’s ×', async () => {
    await open(`${Q} |= "a" |= "b"`);
    await openChip('contains a');
    await userEvent.click(screen.getByRole('button', { name: 'Remove “contains b”' }));
    await flush();
    isEmptyRow();
    act(() => {
      chip('contains a').focus();
    });
    await userEvent.keyboard('{Enter}');
    await flush();
    expect(field()).toHaveValue('a');
    expect(field()).toHaveFocus();
  });

  it('a row that the source refused stays under the focus when a later answer is good', async () => {
    const s = await open(`${Q} |~ "a+"`, false);
    await s.logs.at(-1)?.reject(new ApiError('queryInvalid', 'bad regex: a+ is refused'));
    await flush();
    await userEvent.click(field());
    await press('Refresh now');
    await answer(s);
    await flush();
    expect(field()).toHaveValue('a+');
    expect(field()).toHaveFocus();
    act(() => {
      textbox().focus();
    });
    await flush();
    isEmptyRow();
  });

  it('without a place to look in, and in a count, it says why there is no new row', async () => {
    await open(`sum(count_over_time(${Q}[5m]))`, false);
    const group = screen.getByRole('group', { name: 'Text in the lines' });
    expect(group).toHaveTextContent('This query counts lines. Change it in its text.');
    expect(rows()).toHaveLength(0);
  });

  it.each([
    ['| json', `${Q} | json`, 'said'],
    ['| line_format "x"', `${Q} | line_format "x" |~ "a{b"`, ''],
  ])('a brace in a new pattern, with %s', async (stage, want, why) => {
    const s = await open(`${Q} ${stage}`, false);
    await add();
    write('a{b');
    await choose('matches the pattern');
    expect(queryOf(s)).toBe(want);
    expect(field()).toHaveValue('a{b');
    if (why === '') expect(note()).toBe('');
    else expect(note()).toMatch(/^A brace is for a number of repeats/);
  });

  it('what the source refuses stands at its row', async () => {
    const s = await open(`${Q} |= "x" |~ "\\\\y"`, false);
    await s.logs
      .at(-1)
      ?.reject(new ApiError('queryInvalid', 'bad regex: \\y unrecognized escape sequence'));
    await flush();
    expect(rows()).toHaveLength(2);
    expect(note(0)).toBe('The source says: bad regex: \\y unrecognized escape sequence');
    expect(note(1)).toBe('');
    expect(newText()).toBeVisible();
    // Mended, it folds.
    write('y');
    await key('Enter');
    isEmptyRow();
    expect(lines()).toEqual(['contains x', 'matches the pattern y']);
  });
});
