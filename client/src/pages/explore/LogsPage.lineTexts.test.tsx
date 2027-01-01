// unit:log-line-texts (SRF-081, T09-029): the rows of texts in the lines on the log page, without a word of its language.
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { lines, newText, open, press, queryOf, undoKey } from '../../test/logPageSteps';
import { flush, installLogsLayout, setDraft, textbox } from '../../test/logsPageKit';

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
    expect(field()).toHaveFocus();
    expect(rows()).toHaveLength(2);
    expect(newText()).toHaveValue('');
    // What is typed and doesn't run yet stays as it is when another row goes.
    write('kept', 1);
    await press('Remove “doesn’t contain a”');
    expect(field()).toHaveValue('kept');
  });

  it('more than three rows scroll by themselves, with the empty one', async () => {
    const all = () => screen.getByRole('group', { name: 'Text in the lines' });
    await open(`${Q} |= "a" |= "b"`);
    expect(all()).not.toHaveAttribute('data-many');
    await add();
    write('c', 2);
    await key('Enter', 2);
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
    expect(field()).toHaveFocus();
    await press('Or another one', row(0));
    expect(field(0, 1)).toHaveFocus();
    write('refused', 0, 1);
    await key('Enter', 0, 1);
    expect(queryOf(s)).toBe(`${Q} |= "timeout" or "refused"`);
    expect(lines()).toEqual(['contains any of timeout or refused']);
    await choose('contains none of');
    expect(queryOf(s)).toBe(`${Q} != "timeout" or "refused"`);
    await press('Aa, capitals count', row(0));
    expect(queryOf(s)).toBe(`${Q} !~ "(?i)timeout" or "(?i)refused"`);
    expect(lines()).toEqual(['contains none of timeout or refused']);
    await choose('matches none of');
    // It reads like the texts, and was chosen as a pattern.
    expect(lines()).toEqual(['matches none of timeout or refused']);
    for (const text of ['!= "timeout" or "refused"', '|= "timeout" or "refused"', '|= "timeout"']) {
      await undoKey();
      expect(queryOf(s)).toBe(`${Q} ${text}`);
    }
    expect(lines()).toEqual(['contains timeout']);
  });

  it('what was typed goes along with a choice, and runs on leaving the row', async () => {
    const s = await open(`${Q} |= "a"`);
    act(() => {
      field().focus();
    });
    write('10.0.0.0/8');
    await choose('has no IP address');
    expect(queryOf(s)).toBe(`${Q} != ip("10.0.0.0/8")`);
    act(() => {
      field().focus();
    });
    write(' 10.0.0.1 - 10.0.0.9 ');
    act(() => {
      textbox().focus();
    });
    await flush();
    expect(queryOf(s)).toBe(`${Q} != ip("10.0.0.1-10.0.0.9")`);
  });

  it('the size of letters is remembered for the next row', async () => {
    const s = await open(`${Q} |= "a"`);
    await press('Aa, capitals count', row(0));
    expect(queryOf(s)).toBe(`${Q} |~ "(?i)a"`);
    await add();
    write('b', 1);
    await key('Enter', 1);
    expect(queryOf(s)).toBe(`${Q} |~ "(?i)a" |~ "(?i)b"`);
  });

  it('what is wrong is said at its field and never sent; Escape brings back what ran', async () => {
    const s = await open(`${Q} |= "x" |~ "took"`);
    write('took (\\d+ms', 1);
    expect(note(1)).toBe('A bracket isn’t closed. Not run.');
    expect(field(1)).toBeInvalid();
    expect(field(1)).toHaveAccessibleDescription('A bracket isn’t closed. Not run.');
    await key('Enter', 1);
    act(() => {
      field(0).focus();
    });
    await flush();
    expect(queryOf(s)).toBe(`${Q} |= "x" |~ "took"`);
    // Another row goes, and what was typed is still there.
    await press('Remove “contains x”');
    expect(queryOf(s)).toBe(`${Q} |~ "took"`);
    expect(field(0)).toHaveValue('took (\\d+ms');
    await key('Escape');
    expect(field(0)).toHaveValue('took');
    expect(note()).toBe('');
    write('');
    await key('Enter');
    expect(note()).toBe('Write what to look for. Not run.');
    expect(queryOf(s)).toBe(`${Q} |~ "took"`);
  });

  it('a field left empty is no text, and Backspace takes it away', async () => {
    const s = await open(`${Q} |= "a" or "b"`);
    write('');
    await key('Enter');
    expect(queryOf(s)).toBe(`${Q} |= "b"`);
    await press('Or another one', row(0));
    await key('Backspace', 0, 1);
    expect(fields()).toHaveLength(1);
    expect(field()).toHaveFocus();
  });

  it('× goes on to the next row; a row that never ran goes without a step', async () => {
    const s = await open(`${Q} |= "a" != "b"`);
    await press('Remove “contains a”');
    expect(queryOf(s)).toBe(`${Q} != "b"`);
    expect(document.activeElement).toHaveAccessibleName('Remove “doesn’t contain b”');
    await add();
    write('never', 1);
    await press('Remove “contains never”');
    expect(lines()).toEqual(['doesn’t contain b']);
    expect(queryOf(s)).toBe(`${Q} != "b"`);
    expect(document.activeElement).toHaveAttribute('data-line-new');
  });

  it('of two rows alike the one that is taken out goes, and the other lives on with what was typed', async () => {
    for (const k of [0, 1]) {
      const s = await open(`${Q} |= "a" |= "a"`);
      write('kept', 1 - k);
      fireEvent.click(within(row(k)).getByRole('button', { name: /^Remove/ }));
      await flush();
      expect(lines()).toHaveLength(1);
      expect(field()).toHaveValue('kept');
      await key('Enter');
      expect(queryOf(s)).toBe(`${Q} |= "kept"`);
      await choose('doesn’t contain');
      expect(queryOf(s)).toBe(`${Q} != "kept"`);
      await press('Aa, capitals count', row(0));
      expect(queryOf(s)).toBe(`${Q} !~ "(?i)kept"`);
      cleanup();
    }
  });

  it('nothing to look for is said and never sent, also as an address or of several', async () => {
    const s = await open(`${Q} |= ""`);
    await choose('has an IP address');
    expect(queryOf(s)).toBe(`${Q} |= ""`);
    expect(note()).toBe('Write what to look for. Not run.');
    cleanup();
    const t = await open(`${Q} |= "a" or "b"`);
    write('', 0, 0);
    write('', 0, 1);
    await key('Enter');
    expect(queryOf(t)).toBe(`${Q} |= "a" or "b"`);
    expect(note()).toBe('Write what to look for. Not run.');
  });

  it('text typed by hand shows as rows, and what no choice says stays as it is written', async () => {
    const s = await open(`${Q} |~ "(?i)a" or "b" | line_format "x" |= "" |> "y"`);
    expect(lines()).toEqual(['|~ "(?i)a" or "b"', 'new', '|> "y"']);
    expect(rows().map((_, k) => note(k))).toEqual([
      'Capitals count in some of its texts only. Change it in the text.',
      'Keeps every line.',
      'The source doesn’t know this sign and refuses the query.',
      '',
    ]);
    expect(within(row(1)).getByText('of the changed line')).toBeInTheDocument();
    await press('not', row(0));
    expect(queryOf(s)).toContain('!~ "(?i)a" or "b"');
    await press('Remove “|> "y"”');
    expect(queryOf(s)).toBe(`${Q} !~ "(?i)a" or "b" | line_format "x" |= ""`);
    setDraft(`${Q} != "typed`);
    await flush();
    expect(lines()).toHaveLength(0);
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
    expect(note(1)).toBe('The source says: bad regex: \\y unrecognized escape sequence');
    expect(note(0)).toBe('');
  });
});
