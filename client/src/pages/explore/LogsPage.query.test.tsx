// unit:log-page (SRF-035, SRF-081, T09 §4.10): the box, the chips, the text and the fields are one query; its states.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogFieldsRequest } from '../../api/logFields';
import { ApiError } from '../../api/types';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { logFrame } from '../../test/logFrames';
import {
  fieldsAnswer,
  flush,
  installLogsLayout,
  listItems,
  logField,
  logsUrl,
  openLogs,
  page,
  ready,
  rowsOf,
  scriptedLogsPageApi,
  setDraft,
  textbox,
  volumeAnswer,
} from '../../test/logsPageKit';

vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

const Q = '{app="a"}';

let restoreLayout: () => void = () => undefined;
beforeEach(() => {
  installResizeObserver();
  restoreLayout = installLogsLayout();
});
afterEach(() => {
  restoreLayout();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Opened = Awaited<ReturnType<typeof open>>;

/** The page with a scripted API; `answered` with lines, volume and fields. */
async function open(q: string | undefined, answered = true) {
  const s = scriptedLogsPageApi();
  s.api.logLabels = () => Promise.resolve({ values: ['app', 'pod', 'level'] } as never);
  s.api.logLabelValues = (_t, name) =>
    Promise.resolve({ values: name === 'app' ? ['a', 'shop'] : [] } as never);
  const r = openLogs(logsUrl(q), { api: s.api });
  await ready();
  const all = { ...s, ...r };
  if (q !== undefined && answered) await answer(all);
  return all;
}

/** Answers the newest read of each kind. */
async function answer(s: Pick<Opened, 'logs' | 'volume' | 'fields'>, fields = fieldsAnswer()) {
  const n = s.fields.length;
  await waitFor(() => {
    expect(s.logs.length).toBeGreaterThan(0);
  });
  await s.logs.at(-1)?.resolve(page(rowsOf(3)));
  await s.volume.at(-1)?.resolve(volumeAnswer());
  await waitFor(() => {
    expect(s.fields.length).toBeGreaterThan(n);
  });
  await s.fields.at(-1)?.resolve(fields);
}

const box = () => screen.getByRole<HTMLInputElement>('combobox', { name: 'Search the logs' });
const type = (value: string) => {
  fireEvent.change(box(), { target: { value, selectionStart: value.length } });
};
const enter = async () => {
  fireEvent.keyDown(box(), { key: 'Enter' });
  await flush();
};
const queryOf = (s: Pick<Opened, 'router'>) =>
  new URLSearchParams(s.router.state.location.search).get('q');
const press = async (name: string | RegExp, within_: HTMLElement = document.body) => {
  fireEvent.click(within(within_).getByRole('button', { name }));
  await flush();
};
const grid = () => screen.getByRole('grid', { name: 'Fields and their values' });
const chips = () => [...document.querySelectorAll('[data-log-chips] li')].map((c) => c.textContent);
const undoKey = async (o: KeyboardEventInit = {}) => {
  fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, ...o });
  await flush();
};

describe('unit:log-page the box', () => {
  it('makes filters of words and fields, runs them and is empty again', async () => {
    const s = await open(Q);
    type('timeout -debug status:502 level:error');
    await enter();
    const text =
      '{app="a"} |= "timeout" != "debug" | json | status="502" | detected_level=~"(?i)error|err"';
    expect(queryOf(s)).toBe(text);
    expect(textbox()).toHaveValue(text);
    expect(box()).toHaveValue('');
    expect(chips()).toEqual([
      'app is a',
      'contains “timeout”',
      'doesn’t contain “debug”',
      'read as JSON',
      'status is 502',
      'level is error',
    ]);
    // What is new lights up in the text.
    expect(textbox().dataset['lit']).toBe(text.slice(Q.length));
    await waitFor(() => {
      expect(s.logs.at(-1)?.req.query).toBe(text);
    });
  });

  it('takes a whole query', async () => {
    const s = await open(Q);
    type('{app="shop"} |= "x"');
    await enter();
    expect(queryOf(s)).toBe('{app="shop"} |= "x"');
    expect(box()).toHaveValue('');
  });

  it('asks about a name that is no field, and puts the near one in', async () => {
    const s = await open(Q);
    type('statuscode:ok');
    await enter();
    expect(queryOf(s)).toBe(Q);
    expect(box()).toHaveValue('statuscode:ok');
    expect(
      screen.getByText(
        'No field statuscode was found in the lines looked at. Did you mean status?',
      ),
    ).toBeInTheDocument();
    await press('Use status');
    expect(queryOf(s)).toBe('{app="a"} | json | status="ok"');
    expect(screen.queryByText(/statuscode/)).toBeNull();
  });

  it('waits for the fields with what needs them, and goes on by itself', async () => {
    const s = await open(Q, false);
    type('slow status:502');
    await enter();
    // The word is no field: it runs at once.
    expect(queryOf(s)).toBe('{app="a"} |= "slow"');
    expect(box()).toHaveValue('status:502');
    await answer(s);
    await waitFor(() => {
      expect(queryOf(s)).toBe('{app="a"} |= "slow" | json | status="502"');
    });
    expect(box()).toHaveValue('');
  });

  it('suggests fields and values, chosen by keys', async () => {
    const s = await open(Q);
    fireEvent.keyDown(document.body, { key: '/' });
    expect(box()).toHaveFocus();
    const options = () => screen.queryAllByRole('option').map((o) => o.textContent);
    expect(options()).toEqual([
      'level:2 values',
      'status:number',
      'took:number',
      'request_id:many values',
      'rare:1 value',
    ]);
    type('stat');
    fireEvent.keyDown(box(), { key: 'ArrowDown' });
    expect(box().getAttribute('aria-activedescendant')).toBe(screen.getAllByRole('option')[0]?.id);
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box()).toHaveValue('status:');
    // Those of the sample at once, all of them when they are counted.
    expect(options()).toEqual(['status:2004,000', 'status:5021,000']);
    await waitFor(() => {
      expect(s.values.some((v) => v.req.field === 'status')).toBe(true);
    });
    await s.values
      .find((v) => v.req.field === 'status')
      ?.resolve({
        values: [
          { value: '200', lines: 4100 },
          { value: '404', lines: 7 },
        ],
        exact: true,
        reason: null,
        lines: 5000,
        more: false,
      });
    expect(options()).toEqual(['status:2004,100', 'status:4047']);
    fireEvent.keyDown(box(), { key: 'ArrowUp' });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(box()).toHaveValue('status:404 ');
    // Escape closes the list and leaves the text.
    fireEvent.keyDown(box(), { key: 'Escape' });
    expect(options()).toEqual([]);
    await enter();
    expect(queryOf(s)).toBe('{app="a"} | json | status="404"');
  });
});

describe('unit:log-page chips and text', () => {
  it('a chip turns over and goes', async () => {
    const s = await open('{app="a"} |= "x" | detected_level="info"');
    await press('Turn “contains “x”” into its opposite');
    expect(queryOf(s)).toBe('{app="a"} != "x" | detected_level="info"');
    expect(textbox().dataset['lit']).toBe('!=');
    await press('Remove “doesn’t contain “x””');
    expect(queryOf(s)).toBe('{app="a"} | detected_level="info"');
  });

  it('the last label stays, and the page says why', async () => {
    const s = await open(Q);
    await press('Remove “app is a”');
    expect(queryOf(s)).toBe(Q);
    expect(
      screen.getByText('A query needs a service or another label: this one has to stay.'),
    ).toBeInTheDocument();
  });

  it('Backspace in the empty box goes to the chips, and takes one away there', async () => {
    const s = await open('{app="a"} |= "x"');
    box().focus();
    fireEvent.keyDown(box(), { key: 'Backspace' });
    expect(document.activeElement).toHaveAccessibleName('Remove “contains “x””');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Backspace' });
    await flush();
    expect(queryOf(s)).toBe(Q);
    expect(box()).toHaveFocus();
  });

  it('the chips follow the text as it is typed, and a click keeps what was typed', async () => {
    const s = await open(Q);
    setDraft('{app="a"} |= "typed"');
    await waitFor(() => {
      expect(chips()).toEqual(['app is a', 'contains “typed”']);
    });
    expect(queryOf(s)).toBe(Q);
    type('status:502');
    await enter();
    expect(queryOf(s)).toBe('{app="a"} |= "typed" | json | status="502"');
  });

  it('Undo and Back step through clicks and edits alike', async () => {
    const s = await open(Q);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
    type('one');
    await enter();
    setDraft('{app="a"} |= "one" |= "two"');
    fireEvent.keyDown(textbox(), { key: 'Enter', shiftKey: true });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} |= "one" |= "two"');
    await undoKey();
    expect(queryOf(s)).toBe('{app="a"} |= "one"');
    expect(textbox()).toHaveValue('{app="a"} |= "one"');
    await undoKey({ shiftKey: true });
    expect(queryOf(s)).toBe('{app="a"} |= "one" |= "two"');
    await act(() => s.router.navigate(-1));
    expect(queryOf(s)).toBe('{app="a"} |= "one"');
    await press('Undo');
    expect(queryOf(s)).toBe(Q);
    // Nothing before it: the page stays.
    await undoKey();
    expect(queryOf(s)).toBe(Q);
  });

  it('Undo leaves the text field its own, and drops what was typed first', async () => {
    const s = await open(Q);
    type('one');
    await enter();
    fireEvent.keyDown(textbox(), { key: 'z', ctrlKey: true });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} |= "one"');
    setDraft('{app="b"}');
    await undoKey();
    expect(textbox()).toHaveValue('{app="a"} |= "one"');
    expect(queryOf(s)).toBe('{app="a"} |= "one"');
    await undoKey();
    expect(queryOf(s)).toBe(Q);
  });

  it('Undo gives the query back after the time has changed', async () => {
    const s = await open(Q);
    type('one');
    await enter();
    fireEvent.keyDown(document.body, { key: '=', code: 'Equal' });
    await flush();
    const from = new URLSearchParams(s.router.state.location.search).get('from');
    await undoKey();
    expect(queryOf(s)).toBe(Q);
    expect(new URLSearchParams(s.router.state.location.search).get('from')).toBe(from);
  });

  it('a parser that a click added goes with the last filter that needs it', async () => {
    const s = await open(Q);
    await press('Only status 502', grid());
    expect(queryOf(s)).toBe('{app="a"} | json | status="502"');
    await press('Remove “status is 502”');
    expect(queryOf(s)).toBe(Q);
  });
});

describe('unit:log-page the fields', () => {
  it('level first, five values each with estimates that say so, the rest under More fields', async () => {
    await open(Q);
    expect(screen.getByText('Estimates, from 1,000 of 5,000 lines')).toBeInTheDocument();
    const names = () =>
      [...document.querySelectorAll('[data-field]')].map(
        (f) => (f as HTMLElement).dataset['field'],
      );
    expect(names()).toEqual(['detected_level', 'status', 'took', 'request_id']);
    expect(
      within(grid()).getByRole('button', { name: /^status ?502 ?, about ?1,000$/ }),
    ).toBeInTheDocument();
    await press(/^More fields/);
    expect(names()).toContain('rare');
  });

  it('Only and Not change the smallest part; again takes it back', async () => {
    const s = await open('{app="a"} | json | status=~"200|404"');
    await press('Not status 200', grid());
    expect(queryOf(s)).toBe('{app="a"} | json | status="404"');
    await answer(s);
    await press('Only status 502', grid());
    expect(queryOf(s)).toBe('{app="a"} | json | status="502"');
    await answer(s);
    const only = within(grid()).getByRole('button', { name: 'Only status 502' });
    expect(only).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(only);
    await flush();
    expect(queryOf(s)).toBe('{app="a"} | json');
  });

  it('the level is counted in all lines, without what the query asks of it', async () => {
    const s = await open('{app="a"} | detected_level="error"');
    await waitFor(() => {
      expect(s.values).toHaveLength(1);
    });
    expect(s.values[0]?.req).toMatchObject({
      query: Q,
      field: 'detected_level',
      source: 'metadata',
    });
    await s.values[0]?.resolve({
      values: [
        { value: 'info', lines: 4321 },
        { value: 'error', lines: 12 },
        { value: 'warn', lines: 3 },
      ],
      exact: true,
      reason: null,
      lines: 4336,
      more: false,
    });
    expect(
      within(grid()).getByRole('button', { name: /^level ?info ?, ?4,321$/ }),
    ).toBeInTheDocument();
    expect(
      within(grid()).getByRole('button', { name: /^level ?error ?, ?12 ?, asked for$/ }),
    ).toBeInTheDocument();
  });

  it('an opened field is counted, or says why it is not', async () => {
    const s = await open(Q);
    await press(/^status ?2 values$/, grid());
    const call = () => s.values.find((v) => v.req.field === 'status');
    await waitFor(() => {
      expect(call()).toBeDefined();
    });
    expect(within(grid()).getByText('Counting all lines…')).toBeInTheDocument();
    await call()?.resolve({
      values: [{ value: '200', lines: 700 }],
      exact: false,
      reason: 'many_lines',
      lines: 1000,
      more: false,
    });
    expect(
      within(grid()).getByText(
        'Still estimates: too many lines to count. A shorter time range helps.',
      ),
    ).toBeInTheDocument();
    expect(
      within(grid()).getByRole('button', { name: /^status ?200 ?, about ?3,500$/ }),
    ).toBeInTheDocument();
  });

  it('a range for numbers, and the box for a field with too many values', async () => {
    const s = await open(Q);
    fireEvent.change(screen.getByRole('textbox', { name: 'took from' }), {
      target: { value: 'fast' },
    });
    await press('Only this range of took');
    expect(screen.getByRole('alert')).toHaveTextContent('Write a number such as 500.');
    fireEvent.change(screen.getByRole('textbox', { name: 'took from' }), {
      target: { value: '100' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'took to' }), {
      target: { value: '500' },
    });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'took to' }), { key: 'Enter' });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} | json | took>=100 and took<=500');
    await answer(s);
    await press('Type request_id: to find one', grid());
    expect(box()).toHaveValue('request_id:');
    expect(box()).toHaveFocus();
  });

  it('finds a field, more fields too', async () => {
    await open(Q);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a field' }), {
      target: { value: 'rar' },
    });
    expect(within(grid()).getByRole('button', { name: /^rare ?x/ })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a field' }), {
      target: { value: 'zzz' },
    });
    expect(screen.getByText('No field matches “zzz”')).toBeInTheDocument();
  });

  it('is one stop for Tab, with arrows, o and x', async () => {
    const s = await open(Q);
    const stops = () =>
      [...grid().querySelectorAll<HTMLElement>('[data-rail-row] button')].filter(
        (b) => b.tabIndex === 0,
      );
    expect(stops()).toHaveLength(1);
    act(() => {
      stops()[0]?.focus();
    });
    const key = (k: string) => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: k });
    };
    key('ArrowDown');
    expect(document.activeElement).toHaveAccessibleName(/^level ?info/);
    key('ArrowRight');
    expect(document.activeElement).toHaveAccessibleName('Only level info');
    key('ArrowLeft');
    key('ArrowDown');
    expect(stops()).toEqual([document.activeElement]);
    key('x');
    await flush();
    expect(queryOf(s)).toBe('{app="a"} | detected_level!="error"');
  });

  it('keeps the fields of the query before until the new ones are there, marked as old', async () => {
    const s = await open(Q);
    await press('Only status 502', grid());
    const rail = () => document.querySelector('[data-log-fields]');
    expect(rail()).toHaveAttribute('data-old');
    await answer(
      s,
      fieldsAnswer({ fields: [logField('status', 'query', [['502', 1000]])], level: null }),
    );
    expect(rail()).not.toHaveAttribute('data-old');
  });

  it('an auto-refresh leaves the fields alone; Refresh now reads them again', async () => {
    const s = await open(Q);
    await act(async () => {
      s.clock.refreshed();
      await Promise.resolve();
    });
    await flush();
    expect(s.fields).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(s.logs.length).toBeGreaterThan(1);
    });
    await s.logs.at(-1)?.resolve(page(rowsOf(3), 'c1'));
    // The same question again: nothing looks old meanwhile.
    expect(document.querySelector('[data-old]')).toBeNull();
    await waitFor(() => {
      expect(s.fields).toHaveLength(2);
    });
    expect(document.querySelector('[data-old]')).toBeNull();
  });
});

describe('unit:log-page an opened line', () => {
  it('its fields have Only and Not, by keys too', async () => {
    const s = await open(Q, false);
    const line = '{"status":502,"http":{"X-Route":"/pay"},"none":null}';
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.resolve({
      ...page([]),
      frame: logFrame(
        rowsOf(1, () => line),
        { streams: [{ app: 'a' }] },
      ),
    });
    await waitFor(() => {
      expect(s.fields).toHaveLength(1);
    });
    await s.fields[0]?.resolve(fieldsAnswer());
    await press('Expand line');
    const tree = screen.getByRole('tree', { name: /^Fields of the line/ });
    const actions = () => [...tree.querySelectorAll('[data-field-actions]')].length;
    // A list, an object and a null are no fields.
    expect(actions()).toBe(1);
    fireEvent.click(within(tree).getByText('http'));
    expect(actions()).toBe(2);
    fireEvent.click(within(tree).getByRole('button', { name: 'Not http_X_Route /pay' }));
    await flush();
    expect(queryOf(s)).toBe('{app="a"} | json | http_X_Route!="/pay"');
    fireEvent.keyDown(within(tree).getAllByRole('treeitem')[0] as HTMLElement, { key: 'o' });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} | json | http_X_Route!="/pay" | status="502"');
  });
});

describe('unit:log-page keys', () => {
  it('j and k go through the lines, a makes an alert, and none of them in a text field', async () => {
    const s = await open(Q);
    const key = (k: string) => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: k });
    };
    const line = () => document.activeElement?.querySelector('[data-log-line]')?.textContent;
    key('j');
    expect(line()).toBe('line 0');
    key('j');
    expect(line()).toBe('line 1');
    key('k');
    expect(line()).toBe('line 0');
    box().focus();
    key('a');
    key('j');
    expect(box()).toHaveFocus();
    expect(s.router.state.location.pathname).toMatch(/query\/logql$/);
    box().blur();
    key('a');
    await waitFor(() => {
      expect(s.router.state.location.pathname).toMatch(/alerts\/rules\/new$/);
    });
  });
});

describe('unit:log-page states', () => {
  it('before any query: places to choose, and the words in the box go along', async () => {
    const s = await open(undefined);
    expect(await screen.findByRole('button', { name: 'shop' })).toBeInTheDocument();
    type('slow status:502');
    await enter();
    expect(
      screen.getByText('Choose where to look first: a query needs a service or another label.'),
    ).toBeInTheDocument();
    expect(box()).toHaveValue('slow status:502');
    await press('shop');
    expect(queryOf(s)).toBe('{app="shop"} |= "slow"');
    await answer(s);
    await waitFor(() => {
      expect(queryOf(s)).toBe('{app="shop"} |= "slow" | json | status="502"');
    });
  });

  it('too many streams: places that would run, not a shorter time', async () => {
    const s = await open('{app=~".+"} |= "x"', false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.reject(
      new ApiError('tooBroad', 'query too broad: resolved 100001 streams, exceeding the cap'),
    );
    expect(
      await screen.findByRole('heading', { name: 'That is too much to read at once' }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Narrow the time range' })).toBeNull();
    await press('shop');
    expect(queryOf(s)).toBe('{app="shop"} |= "x"');
  });

  it('a slow read says how long, and stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open(Q, false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    act(() => {
      vi.advanceTimersByTime(4100);
    });
    expect(screen.getByText(/^Still reading, [45] seconds so far$/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(s.logs[0]?.signal?.aborted).toBe(true);
    expect(s.volume[0]?.signal?.aborted).toBe(true);
    expect(screen.getByText('Stopped.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Read again' }));
    await waitFor(() => {
      expect(s.logs).toHaveLength(2);
    });
  });

  it('the lines before stay while others are read, and a late answer changes nothing', async () => {
    const s = await open(Q);
    expect(listItems()).toHaveLength(3);
    type('x');
    await enter();
    await waitFor(() => {
      expect(s.logs).toHaveLength(2);
    });
    expect(listItems()).toHaveLength(3);
    expect(document.querySelector('[data-log-stream]')?.parentElement).toHaveAttribute('data-old');
    type('y');
    await enter();
    await waitFor(() => {
      expect(s.logs).toHaveLength(3);
    });
    expect(s.logs[1]?.signal?.aborted).toBe(true);
    await s.logs[2]?.resolve(page(rowsOf(1, () => 'new')));
    await s.logs[1]?.resolve(page(rowsOf(2, () => 'late')));
    expect(listItems().map((l) => l.textContent)).toEqual(['new']);
  });

  it('no lines: how many there are without the last filter, and a button for that', async () => {
    const s = await open('{app="a"} |= "x" | detected_level="error"', false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.resolve(page([]));
    const without = (r: LogFieldsRequest) => r.query === '{app="a"} |= "x"';
    await waitFor(() => {
      expect(s.fields.some((f) => without(f.req))).toBe(true);
    });
    await s.fields.find((f) => without(f.req))?.resolve(fieldsAnswer());
    expect(
      screen.getByText('Without “detected_level is error” there are 5,000 lines.'),
    ).toBeInTheDocument();
    fireEvent.click(
      within(document.querySelector<HTMLElement>('[data-log-message]') as HTMLElement).getByRole(
        'button',
        { name: 'Remove “detected_level is error”' },
      ),
    );
    await flush();
    expect(queryOf(s)).toBe('{app="a"} |= "x"');
  });

  it('no lines: goes on to the filter that is in the way', async () => {
    const s = await open('{app="a"} |= "/level:error" |= "timeout"', false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.resolve(page([]));
    const read = (query: string) => s.fields.find((f) => f.req.query === query);
    await waitFor(() => {
      expect(read('{app="a"} |= "/level:error"')).toBeDefined();
    });
    const message = within(
      document.querySelector<HTMLElement>('[data-log-message]') as HTMLElement,
    );
    expect(message.queryByRole('button')).toBeNull();
    const none = { ...fieldsAnswer(), sample: { ...fieldsAnswer().sample, lines: 0, total: 0 } };
    await read('{app="a"} |= "/level:error"')?.resolve(none);
    await waitFor(() => {
      expect(read('{app="a"} |= "timeout"')).toBeDefined();
    });
    await read('{app="a"} |= "timeout"')?.resolve(fieldsAnswer());
    expect(
      message.getByText('Without contains “/level:error” there are 5,000 lines.'),
    ).toBeInTheDocument();
    fireEvent.click(message.getByRole('button', { name: 'Remove contains “/level:error”' }));
    await flush();
    expect(queryOf(s)).toBe('{app="a"} |= "timeout"');
  });

  it('no lines whatever filter goes: a longer range is what is left', async () => {
    const s = await open('{app="a"} |= "x"', false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.resolve(page([]));
    const without = (r: LogFieldsRequest) => r.query === '{app="a"}';
    await waitFor(() => {
      expect(s.fields.some((f) => without(f.req))).toBe(true);
    });
    const { sample } = fieldsAnswer();
    await s.fields
      .find((f) => without(f.req))
      ?.resolve({ ...fieldsAnswer(), sample: { ...sample, lines: 0, total: 0 } });
    const message = within(
      document.querySelector<HTMLElement>('[data-log-message]') as HTMLElement,
    );
    expect(message.getByText('Without contains “x” there are none either.')).toBeInTheDocument();
    expect(message.getAllByRole('button').map((b) => b.textContent)).toEqual(['Last 24 hours']);
  });

  it('an error in the text says so there, with the fix that is known', async () => {
    const s = await open('{app="a" |= "x"', false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.reject(
      new ApiError('queryInvalid', "expected '}'", { detail: { position: 9 } }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent("expected '}'");
    await press('Add the closing bracket');
    expect(queryOf(s)).toBe('{app="a"} |= "x"');
  });

  it('a level of the volume filters by it', async () => {
    const s = await open(Q);
    await press(/^Only ?Error/);
    expect(queryOf(s)).toBe('{app="a"} | detected_level=~"(?i)error|err"');
  });

  it('an alert made from log lines counts them', async () => {
    const s = await open('{app="a"} | json | status="502"');
    const states: string[] = [];
    s.router.subscribe((r) => states.push(JSON.stringify(r.location.state)));
    fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    await waitFor(() => {
      expect(s.router.state.location.pathname).toMatch(/alerts\/rules\/new$/);
    });
    expect(states.join()).toContain(
      'sum(count_over_time({app=\\"a\\"} | json | status=\\"502\\" | drop __error__, __error_details__ | keep pulsus_dash_field [5m]))',
    );
  });
});

describe('unit:log-page on a narrow window', () => {
  it('has the fields in a sheet behind a button', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('1000px'),
      media: q,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
    }));
    const s = await open(Q);
    expect(screen.queryByRole('grid', { name: 'Fields and their values' })).toBeNull();
    await press('Fields');
    const sheet = await screen.findByRole('dialog', { name: 'Fields' });
    await press('Only status 502', sheet);
    expect(queryOf(s)).toBe('{app="a"} | json | status="502"');
  });
});
