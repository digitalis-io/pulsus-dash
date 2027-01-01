// unit:log-page (SRF-035, SRF-081, T09 §4.10): the box, the chips, the text and the fields are one query; its states.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogFieldsRequest } from '../../api/logFields';
import { ApiError } from '../../api/types';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { logFrame } from '../../test/logFrames';
import {
  answer,
  box,
  chips,
  enter,
  grid,
  head,
  lines,
  open,
  press,
  queryOf,
  type,
  undoKey,
} from '../../test/logPageSteps';
import {
  beginAnswer,
  fieldsAnswer,
  flush,
  installLogsLayout,
  listItems,
  logField,
  page,
  rowsOf,
  setDraft,
  textbox,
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
    expect(chips()).toEqual(['app is a', 'read as JSON', 'status is 502', 'level is error']);
    expect(lines()).toEqual(['contains timeout', 'doesn’t contain debug']);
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
    // They come with a press or a key in the box, not with the focus.
    expect(options()).toEqual([]);
    fireEvent.click(box());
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
        sample: fieldsAnswer().sample,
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
    const s = await open('{app="a"} | pod="x" | detected_level="info"');
    await press('Turn “pod is x” into its opposite');
    expect(queryOf(s)).toBe('{app="a"} | pod!="x" | detected_level="info"');
    expect(textbox().dataset['lit']).toBe('!=');
    await press('Remove “pod is not x”');
    expect(queryOf(s)).toBe('{app="a"} | detected_level="info"');
  });

  it('without its last label the query is of everything, whose own label stays', async () => {
    const s = await open(`${Q} |= "x"`);
    await press('Remove “app is a”');
    expect(s.begins).toHaveLength(1);
    await s.begins[0]?.resolve(beginAnswer());
    expect(queryOf(s)).toBe('{app=~".+", app!="edge"} |= "x"');
    await press('Remove “has app”');
    expect(queryOf(s)).toBe('{app=~".+", app!="edge"} |= "x"');
    expect(
      screen.getByText('A query needs a service or another label: this one has to stay.'),
    ).toBeInTheDocument();
  });

  it('Backspace in the empty box goes to the chips, and takes one away there', async () => {
    const s = await open('{app="a"} | pod="x"');
    box().focus();
    fireEvent.keyDown(box(), { key: 'Backspace' });
    expect(document.activeElement).toHaveAccessibleName('Remove “pod is x”');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Backspace' });
    await flush();
    expect(queryOf(s)).toBe(Q);
    expect(box()).toHaveFocus();
  });

  it('the chips follow the text as it is typed, and a click keeps what was typed', async () => {
    const s = await open(Q);
    setDraft('{app="a"} |= "typed"');
    await waitFor(() => {
      expect([chips(), lines()]).toEqual([['app is a'], ['contains typed']]);
    });
    expect(queryOf(s)).toBe(Q);
    type('status:502');
    await enter();
    expect(queryOf(s)).toBe('{app="a"} |= "typed" | json | status="502"');
  });

  it('Undo and Back step through clicks and edits alike', async () => {
    const s = await open(Q);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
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
  it('level first, the first fields open, the others closed, and estimates say so', async () => {
    await open(Q);
    const names = () =>
      [...document.querySelectorAll('[data-field]')].map(
        (f) => (f as HTMLElement).dataset['field'],
      );
    expect(names()).toEqual(['detected_level', 'status', 'took', 'request_id', 'rare']);
    const opened = () =>
      within(grid())
        .getAllByRole('button', { expanded: true })
        .map((b) => b.textContent);
    expect(opened()).toEqual(['level, values: 2', 'status, values: 2', 'rare, values: 1']);
    expect(
      within(grid()).getByRole('button', { name: /^status ?502 ?, about ?1,000$/ }),
    ).toBeInTheDocument();
    // Why a number is about, beside its row.
    const value = within(grid()).getByRole('button', { name: /^status ?502/ });
    expect(value).toHaveTextContent(/~1,000$/);
    fireEvent.pointerEnter(value.closest('[role="row"]') as Element, { pointerType: 'mouse' });
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'An estimate, from 1,000 of 5,000 lines.',
    );
    // A press on a head closes it, and the values go.
    await press(head('status', '2'), grid());
    expect(within(grid()).queryByRole('button', { name: /^status ?502/ })).toBeNull();
    expect(opened()).toEqual(['level, values: 2', 'rare, values: 1']);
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
      sample: fieldsAnswer().sample,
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
    // Open at first it has the numbers of the sample; opened by hand it is counted.
    expect(s.values.some((v) => v.req.field === 'status')).toBe(false);
    await press(head('status', '2'), grid());
    await press(head('status', '2'), grid());
    const call = () => s.values.find((v) => v.req.field === 'status');
    await waitFor(() => {
      expect(call()).toBeDefined();
    });
    await call()?.resolve({
      values: [{ value: '200', lines: 700 }],
      exact: false,
      sample: fieldsAnswer().sample,
      reason: 'many_lines',
      lines: 1000,
      more: false,
    });
    const value = within(grid()).getByRole('button', { name: /^status ?200 ?, about ?3,500$/ });
    fireEvent.pointerEnter(value.closest('[role="row"]') as Element, { pointerType: 'mouse' });
    expect(await screen.findByRole('tooltip')).toHaveTextContent(
      'An estimate, from 1,000 of 5,000 lines. There are too many lines to count them all. A shorter time range helps.',
    );
  });

  it('a range for numbers, and the box for a field with too many values', async () => {
    const s = await open(Q);
    await press(head('took', '50+'), grid());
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
    await press(head('request_id', '50+'), grid());
    await press(/^Find another… ?request_id$/, grid());
    expect(box()).toHaveValue('request_id:');
    expect(box()).toHaveFocus();
  });

  it('finds a field, more fields too', async () => {
    await open(Q);
    // The glass in the head opens the field; Escape closes it and gives the focus back.
    await press('Find a field');
    const find = screen.getByRole('searchbox', { name: 'Find a field' });
    expect(find).toHaveFocus();
    fireEvent.change(find, { target: { value: 'rar' } });
    expect(within(grid()).getByRole('button', { name: /^rare ?x/ })).toBeInTheDocument();
    fireEvent.change(find, { target: { value: 'zzz' } });
    expect(screen.getByText('No field matches “zzz”')).toBeInTheDocument();
    fireEvent.keyDown(find, { key: 'Escape' });
    expect(screen.queryByText('No field matches “zzz”')).toBeNull();
    expect(screen.queryByRole('searchbox', { name: 'Find a field' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Find a field' })).toHaveFocus();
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
    expect(document.activeElement).toHaveAttribute('role', 'checkbox');
    key('ArrowRight');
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

describe('unit:log-page Only and Not in every order', () => {
  const POD = '{app="a", pod="p-1"}';
  const PODS = fieldsAnswer({
    fields: [logField('pod', 'label', [['p-1', 1000]]), ...fieldsAnswer().fields],
  });
  const values = (them: readonly (readonly [string, number])[], more = false) => ({
    values: them.map(([value, lines]) => ({ value, lines })),
    exact: true,
    sample: fieldsAnswer().sample,
    reason: null,
    lines: them.reduce((n, [, lines]) => n + lines, 0),
    more,
  });
  const ofField = (name: string) => {
    const f = document.querySelector<HTMLElement>(`[data-field="${name}"]`);
    if (f === null) throw new Error(`no field ${name}`);
    return f;
  };
  /** The values that show, with what is asked of each. */
  const rows = (name: string) =>
    [...ofField(name).querySelectorAll<HTMLElement>('[data-asked], [data-rail-row]')]
      .filter((r) => r.querySelector('[role="checkbox"]') !== null)
      .map((r) => {
        const tick = within(r).getByRole('checkbox');
        const asked = r.dataset['asked'];
        return `${tick.getAttribute('aria-label') ?? ''}${asked === undefined ? '' : ` ${asked}`}`;
      });
  const tick = async (name: string) => {
    fireEvent.click(within(grid()).getByRole('checkbox', { name }));
    await flush();
  };
  const counted = async (
    s: Awaited<ReturnType<typeof open>>,
    field: string,
    them: readonly (readonly [string, number])[],
    more = false,
  ) => {
    await waitFor(() => {
      expect(s.values.some((v) => v.req.field === field)).toBe(true);
    });
    await s.values.findLast((v) => v.req.field === field)?.resolve(values(them, more));
  };

  it('after Only on a label its other values stay, counted without its filter', async () => {
    const s = await open(POD, false);
    await answer(s, PODS);
    await counted(s, 'pod', [
      ['p-0', 40],
      ['p-1', 30],
      ['p-2', 20],
    ]);
    expect(s.values.find((v) => v.req.field === 'pod')?.req.query).toBe(Q);
    expect(rows('pod')).toEqual(['pod p-0', 'pod p-1 only', 'pod p-2']);
    // Another one takes its place.
    await press('Only pod p-2', grid());
    expect(queryOf(s)).toBe('{app="a", pod="p-2"}');
    expect(rows('pod')).toEqual(['pod p-0', 'pod p-1', 'pod p-2 only']);
  });

  it('a tick takes a second value in, and out again', async () => {
    const s = await open(POD, false);
    await answer(s, PODS);
    await counted(s, 'pod', [
      ['p-0', 40],
      ['p-1', 30],
      ['p-2', 20],
    ]);
    await tick('pod p-0');
    expect(queryOf(s)).toBe('{app="a", pod=~"p-1|p-0"}');
    expect(within(grid()).getByRole('checkbox', { name: 'pod p-0' })).toBeChecked();
    expect(within(grid()).getByRole('checkbox', { name: 'pod p-2' })).not.toBeChecked();
    await tick('pod p-1');
    expect(queryOf(s)).toBe('{app="a", pod="p-0"}');
    await tick('pod p-0');
    expect(queryOf(s)).toBe(Q);
    await undoKey();
    expect(queryOf(s)).toBe('{app="a", pod="p-0"}');
    await act(() => s.router.navigate(-1));
    expect(queryOf(s)).toBe(Q);
  });

  it('all values that were counted show, and those that are asked for', async () => {
    const s = await open('{app="a", pod=~"p-8|p-9"}', false);
    await answer(s, PODS);
    await counted(
      s,
      'pod',
      Array.from({ length: 9 }, (_, k) => [`p-${String(k)}`, 90 - k] as const),
      true,
    );
    // The last is not among the counted.
    expect(rows('pod')).toHaveLength(10);
    expect(rows('pod').slice(-2)).toEqual(['pod p-8 only', 'pod p-9 only']);
    // The server has more.
    const pod = within(ofField('pod'));
    expect(pod.getByRole('button', { name: head('pod', '50+') })).toBeInTheDocument();
    expect(pod.getByRole('button', { name: /^Find another…/ })).toBeInTheDocument();
  });

  it('the values stay in their places until the new counts are there', async () => {
    const s = await open(Q);
    expect(rows('status')).toEqual(['status 200', 'status 502']);
    await press('Only status 502', grid());
    await answer(
      s,
      fieldsAnswer({ fields: [logField('status', 'query', [['502', 1000]])], level: null }),
    );
    // Not counted yet.
    expect(rows('status')).toEqual(['status 200', 'status 502 only']);
    // Taken back, before the fields of that query are there.
    await press('Only status 502', grid());
    expect(rows('status')).toEqual(['status 200', 'status 502']);
  });

  it('fields stay open, closed and in their places when a click adds their parser', async () => {
    const s = await open(Q);
    await press(head('took', '50+'), grid());
    await press(head('rare', '1'), grid());
    await press('Only status 502', grid());
    await answer(
      s,
      fieldsAnswer({
        fields: [
          logField('took', 'query', [], { type: 'int', distinct: 300, min: 1, max: 900 }),
          logField('rare', 'query', [['x', 3]], { lines: 3 }),
          logField('status', 'query', [['502', 1000]]),
        ],
        level: null,
      }),
    );
    // In their places too.
    expect(
      within(grid())
        .getAllByRole('button', { expanded: true })
        .map((b) => b.textContent.split(',')[0]),
    ).toEqual(['status', 'took']);
    expect(within(ofField('rare')).getByRole('button', { expanded: false })).toBeInTheDocument();
  });

  it('the only label keeps its other values too, though nobody can count them', async () => {
    const s = await open(Q, false);
    await answer(
      s,
      fieldsAnswer({ fields: [logField('app', 'label', [['a', 1000]])], level: null }),
    );
    await waitFor(() => {
      expect(rows('app')).toEqual(['app a only', 'app shop']);
    });
    await tick('app shop');
    expect(queryOf(s)).toBe('{app=~"a|shop"}');
    await press('Only app a', grid());
    expect(queryOf(s)).toBe('{app="shop"}');
  });

  it('after Only, Not is there for what is taken in alone, and the key says why', async () => {
    const s = await open('{app="a"} | detected_level="info"');
    await counted(s, 'detected_level', [
      ['info', 900],
      ['error', 100],
    ]);
    const not = (name: string) => within(grid()).queryByRole('button', { name });
    expect(not('Not level error')).toBeNull();
    expect(not('Not level info')).toBeInTheDocument();
    act(() => {
      within(grid())
        .getByRole('button', { name: /^level ?error/ })
        .focus();
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'x' });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} | detected_level="info"');
    expect(screen.getByText('The query says so already.')).toBeInTheDocument();
    // Of two, Not leaves the other; of one, all but that.
    await tick('level error');
    expect(queryOf(s)).toBe('{app="a"} | detected_level=~"info|error"');
    await press('Not level error', grid());
    expect(queryOf(s)).toBe('{app="a"} | detected_level="info"');
    await press('Not level info', grid());
    expect(queryOf(s)).toBe('{app="a"} | detected_level!="info"');
  });

  it('Only after Not, and a tick on what is left out', async () => {
    const s = await open('{app="a"} | json | status!="502"');
    expect(rows('status')).toEqual(['status 200', 'status 502 not']);
    await tick('status 502');
    expect(queryOf(s)).toBe('{app="a"} | json | status="502"');
    await undoKey();
    await press('Not status 502', grid());
    expect(queryOf(s)).toBe('{app="a"} | json');
    await undoKey();
    await press('Only status 200', grid());
    expect(queryOf(s)).toBe('{app="a"} | json | status="200"');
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
  it('without a query for everything: places to choose, and the words in the box go along', async () => {
    const s = await open(undefined);
    await s.begins[0]?.resolve(beginAnswer({ text: null, label: null, reason: 'refused' }));
    expect(await screen.findByRole('button', { name: 'shop' })).toBeInTheDocument();
    type('slow status:502');
    await enter();
    expect(
      screen.getByText(
        'There is no query for the lines of everything. Choose a label and value below.',
      ),
    ).toBeInTheDocument();
    expect(box()).toHaveValue('slow status:502');
    await press('shop');
    expect(queryOf(s)).toBe('{app="shop"} |= "slow"');
    // The box is ready for more, and covers nothing.
    expect(box()).toHaveFocus();
    expect(box()).toHaveAttribute('aria-expanded', 'false');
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
    // Nothing says or shows that something is read.
    expect(screen.queryByText('Loading log lines…')).toBeNull();
    expect(screen.queryByText('Looking for fields…')).toBeNull();
    expect(document.querySelector('[data-skeleton], main [aria-busy="true"]')).toBeNull();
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
