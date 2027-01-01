// unit:log-page truth (SRF-035, SRF-081, T09 §4.10): a number belongs to the query and time that show, is marked as old, or
// isn't there; Undo and typing lose nothing; a button that is offered works.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogFieldValuesResult, LogSample } from '../../api/logFields';
import { ApiError } from '../../api/types';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { formatMoment } from '../../i18n/format';
import { createClock } from '../../state/clock';
import { logFrame } from '../../test/logFrames';
import {
  answer,
  box,
  chips,
  lines,
  enter,
  grid,
  head,
  open,
  press,
  queryOf,
  type,
  undoKey,
  type Opened,
} from '../../test/logPageSteps';
import {
  beginAnswer,
  fieldsAnswer,
  flush,
  HOUR,
  installLogsLayout,
  logField,
  logsUrl,
  openLogs,
  page,
  placesAnswer,
  rowsOf,
  scriptedLogsPageApi,
  setDraft,
  textbox,
  volumeAnswer,
  W0,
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
});

const sample = (lines: number, total?: number): LogSample => ({
  lines,
  ...(total === undefined ? {} : { total }),
  exact: lines === total,
  reads: 1,
  missed: 0,
  partial: 0,
});

const values = (o: Partial<LogFieldValuesResult>): LogFieldValuesResult => ({
  values: [
    { value: 'info', lines: 940 },
    { value: 'error', lines: 12 },
  ],
  sample: sample(1000, 1_000_000),
  exact: false,
  reason: null,
  lines: 1000,
  more: false,
  ...o,
});

/** The words of a value's row: its name, whether it is a guess, its count. */
const rowOf = (name: RegExp) => within(grid()).getByRole('button', { name });
const old = (el: Element | null) => el?.closest('[data-old]') !== null;

describe('unit:log-page truth: counts have their own sample', () => {
  const ASKED = '{app="a"} | detected_level="error"';

  it('an estimate without the level filter is scaled by its own lines, not by those on screen', async () => {
    const s = await open(ASKED, false);
    await answer(s, fieldsAnswer({ sample: sample(300, 300) }));
    await waitFor(() => {
      expect(s.values).toHaveLength(1);
    });
    await s.values[0]?.resolve(values({ reason: 'many_lines' }));
    expect(rowOf(/^level ?info ?, about ?940k$/)).toBeInTheDocument();
  });

  it('all lines counted, but not how many: no number is made up for them', async () => {
    const s = await open('{app="a"} | json | status="200"');
    await waitFor(() => {
      expect(s.values.some((v) => v.req.field === 'status')).toBe(true);
    });
    await s.values
      .find((v) => v.req.field === 'status')
      ?.resolve(values({ values: [{ value: '200', lines: 70_000 }], exact: true, lines: null }));
    expect(rowOf(/^status ?200 ?, ?70k ?, asked for$/)).toBeInTheDocument();
  });
});

describe('unit:log-page truth: what is of another question is marked', () => {
  it('the counts of the level, until those of the new query are there', async () => {
    const s = await open(Q);
    const calls = () => s.values.filter((v) => v.req.field === 'detected_level');
    await waitFor(() => {
      expect(calls()).toHaveLength(1);
    });
    await calls()[0]?.resolve(values({ exact: true, lines: 952 }));
    expect(old(rowOf(/^level ?info/))).toBe(false);
    await press('Only status 502', grid());
    await answer(s);
    await waitFor(() => {
      expect(calls()).toHaveLength(2);
    });
    expect(old(rowOf(/^level ?info/))).toBe(true);
    await calls()[1]?.resolve(values({ exact: true, lines: 20 }));
    expect(old(rowOf(/^level ?info/))).toBe(false);
  });

  it('the counts of an opened field', async () => {
    const s = await open(Q);
    const calls = () => s.values.filter((v) => v.req.field === 'status');
    await press(head('status', '2'), grid());
    await press(head('status', '2'), grid());
    await waitFor(() => {
      expect(calls()).toHaveLength(1);
    });
    const counted = { values: [{ value: '200', lines: 5 }], exact: true, lines: 5 };
    await calls()[0]?.resolve(values(counted));
    expect(old(rowOf(/^status ?200 ?, ?5$/))).toBe(false);
    type('x');
    await enter();
    await answer(s);
    await waitFor(() => {
      expect(calls()).toHaveLength(2);
    });
    expect(old(rowOf(/^status ?200/))).toBe(true);
  });

  const volumeCard = () => screen.getByRole('region', { name: 'Volume' });
  const next = async (): Promise<Opened> => {
    const s = await open(Q);
    expect(old(volumeCard())).toBe(false);
    type('x');
    await enter();
    await waitFor(() => {
      expect(s.volume.length).toBeGreaterThan(1);
    });
    return s;
  };

  it('the volume, when the lines come first', async () => {
    const s = await next();
    await s.logs.at(-1)?.resolve(page(rowsOf(2)));
    expect(old(volumeCard())).toBe(true);
    await s.volume.at(-1)?.resolve(volumeAnswer());
    expect(old(volumeCard())).toBe(false);
  });

  it('the volume is new as soon as it is there, before the lines', async () => {
    const s = await next();
    await s.volume.at(-1)?.resolve(volumeAnswer());
    expect(old(volumeCard())).toBe(false);
  });

  it('the volume, after its own failure and after that of the lines', async () => {
    const s = await next();
    await s.logs.at(-1)?.resolve(page(rowsOf(2)));
    await s.volume.at(-1)?.reject(new ApiError('unavailable', 'x'));
    expect(old(volumeCard())).toBe(true);
    expect(screen.getByText('of the query before')).toBeInTheDocument();
    type('y');
    await enter();
    await s.logs.at(-1)?.reject(new ApiError('unavailable', 'x'));
    expect(old(volumeCard())).toBe(true);
  });
});

describe('unit:log-page truth: Undo has its own steps', () => {
  const keys = (n: number, o: KeyboardEventInit = {}) => {
    act(() => {
      for (let i = 0; i < n; i++) {
        fireEvent.keyDown(document.body, { key: 'z', ctrlKey: true, ...o });
      }
    });
    return flush();
  };

  it('presses in one go never leave the page, and Redo gives each step back once', async () => {
    const s = await open(undefined);
    await s.begins[0]?.resolve(beginAnswer({ text: null, label: null, reason: 'refused' }));
    await act(() => s.router.navigate('/t/demo/boards'));
    await act(() => s.router.navigate('/t/demo/query/logql'));
    // The address has no time, so it is another range with a question of its own.
    await waitFor(() => {
      expect(s.begins).toHaveLength(2);
    });
    await s.begins[1]?.resolve(beginAnswer({ text: null, label: null, reason: 'refused' }));
    await screen.findByRole('button', { name: 'shop' });
    await press('shop');
    type('one');
    await enter();
    type('two');
    await enter();
    expect(queryOf(s)).toBe('{app="shop"} |= "one" |= "two"');
    await keys(2);
    expect(queryOf(s)).toBe('{app="shop"}');
    await keys(5);
    expect(s.router.state.location.pathname).toMatch(/query\/logql$/);
    expect(queryOf(s) ?? '').toBe('');
    await keys(2, { shiftKey: true });
    expect(queryOf(s)).toBe('{app="shop"} |= "one"');
    await keys(9, { shiftKey: true });
    expect(queryOf(s)).toBe('{app="shop"} |= "one" |= "two"');
  });

  it('after A, B, A and another time it goes back through them and stops', async () => {
    const s = await open(Q);
    type('b');
    await enter();
    await press('Remove “contains b”');
    expect(queryOf(s)).toBe(Q);
    fireEvent.keyDown(document.body, { key: '=', code: 'Equal' });
    await flush();
    await undoKey();
    expect(queryOf(s)).toBe('{app="a"} |= "b"');
    await undoKey();
    expect(queryOf(s)).toBe(Q);
    await undoKey();
    expect(queryOf(s)).toBe(Q);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
  });

  it('leaves Wrap and the order as they are', async () => {
    const s = await open(Q);
    type('b');
    await enter();
    await answer(s);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Wrap lines' }));
    await flush();
    fireEvent.click(screen.getByRole('radio', { name: 'Oldest first' }));
    await flush();
    await undoKey();
    expect(queryOf(s)).toBe(Q);
    const search = new URLSearchParams(s.router.state.location.search);
    expect([search.get('wrap'), search.get('dir')]).toEqual(['on', 'forward']);
  });

  it('the browser’s Back and Forward stay its own, and Undo goes on from where they lead', async () => {
    const s = await open(Q);
    type('b');
    await enter();
    type('c');
    await enter();
    await act(() => s.router.navigate(-1));
    expect(queryOf(s)).toBe('{app="a"} |= "b"');
    expect(textbox()).toHaveValue('{app="a"} |= "b"');
    await undoKey();
    expect(queryOf(s)).toBe(Q);
    await undoKey({ shiftKey: true });
    await undoKey({ shiftKey: true });
    expect(queryOf(s)).toBe('{app="a"} |= "b" |= "c"');
  });
});

describe('unit:log-page truth: nothing typed is lost', () => {
  it('in the text, typed between Run and the page that follows', async () => {
    const s = await open(Q);
    act(() => {
      setDraft('{app="a"} |= "x"');
      fireEvent.keyDown(textbox(), { key: 'Enter', ctrlKey: true });
      setDraft('{app="a"} |= "x" |= "y"');
    });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} |= "x"');
    expect(textbox()).toHaveValue('{app="a"} |= "x" |= "y"');
    expect(lines()).toContain('contains y');
    // And it is what runs next.
    fireEvent.keyDown(textbox(), { key: 'Enter', ctrlKey: true });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} |= "x" |= "y"');
  });

  it('in the box, typed right after Enter', async () => {
    const s = await open(Q);
    act(() => {
      type('one');
      fireEvent.keyDown(box(), { key: 'Enter' });
      type('two');
    });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} |= "one"');
    expect(box()).toHaveValue('two');
  });
});

describe('unit:log-page truth: buttons that work', () => {
  it('one level of several goes, and the others keep all their spellings', async () => {
    const s = await open('{app="a"} | detected_level=~"(?i)error|err|warn|warning"');
    await press('Only level error', grid());
    expect(queryOf(s)).toBe('{app="a"} | detected_level=~"(?i)warn|warning"');
  });

  it('“Use status” takes the search for text away and filters, in one step', async () => {
    const s = await open(Q);
    type('statuscode:500');
    await enter();
    expect(queryOf(s)).toBe('{app="a"} |= "statuscode:500"');
    await press('Use status');
    expect(queryOf(s)).toBe('{app="a"} | json | status="500"');
    await undoKey();
    expect(queryOf(s)).toBe('{app="a"} |= "statuscode:500"');
  });

  it('the Inspector filters by a label, by metadata and by a field of the line', async () => {
    for (const [name, text] of [
      ['Only app a', Q],
      ['Not pod p1', '{app="a"} | pod!="p1"'],
      ['Only status 502', '{app="a"} | status="502"'],
    ] as const) {
      const s = await open(Q, false);
      await waitFor(() => {
        expect(s.logs).toHaveLength(1);
      });
      const frame = logFrame(rowsOf(1), { streams: [{ app: 'a' }] });
      await s.logs[0]?.resolve({
        ...page([]),
        frame: { ...frame, metadata: [{ pod: 'p1' }], parsed: [{ status: '502' }] },
      });
      fireEvent.click(document.querySelector('[data-log-row]') as HTMLElement);
      await screen.findByRole('button', { name });
      await press(name);
      expect(queryOf(s)).toBe(text);
      s.view.unmount();
    }
  });

  it('a counting query over too many streams says what to change, and offers no places', async () => {
    const s = await open('sum(count_over_time({app=~".+"}[5m]))', false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.reject(
      new ApiError('tooBroad', 'query too broad: resolved 100001 streams, exceeding the cap'),
    );
    expect(await screen.findByText('That is too much to read at once')).toBeInTheDocument();
    expect(screen.getByText(/Change the part in braces in its text/)).toBeInTheDocument();
    expect(screen.getByText(/resolved 100001 streams/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Narrow the time range' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'shop' })).toBeNull();
  });

  it('no alert is made from a query that can’t be counted, and the page says why', async () => {
    const s = await open('{app="a"} | json | unwrap took');
    fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    await flush();
    expect(s.router.state.location.pathname).toMatch(/query\/logql$/);
    expect(screen.getByText(/An alert can’t be made from this query/)).toBeInTheDocument();
  });
});

describe('unit:log-page truth: nothing is said to be read that isn’t', () => {
  const idle = () => {
    expect(screen.queryByText('Loading log lines…')).toBeNull();
    expect(screen.queryByText('Looking for fields…')).toBeNull();
    expect(document.querySelector('[data-skeleton]')).toBeNull();
    expect(document.querySelector('main [aria-busy="true"]')).toBeNull();
  };

  it('after a first read that fails', async () => {
    const s = await open(Q, false);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.reject(new ApiError('unavailable', 'x'));
    await s.volume[0]?.reject(new ApiError('unavailable', 'x'));
    idle();
  });

  it('on a query without lines nobody can tell what a field is', async () => {
    const s = await open('{app="a"} |= "nothing"', false);
    await answer(s, fieldsAnswer({ sample: sample(0, 0), fields: [], level: null }));
    type('status:500');
    await enter();
    expect(queryOf(s)).toBe('{app="a"} |= "nothing"');
    expect(box()).toHaveValue('status:500');
    expect(screen.getByText(/no lines to look at/)).toBeInTheDocument();
    expect(screen.queryByText(/There is no field/)).toBeNull();
  });

  it('over 31 days the fields are those of the last 31, and the page says so', async () => {
    const s = await open(Q, false, 'from=now-60d&to=now&refresh=off');
    await answer(s);
    const req = s.fields[0]?.req;
    expect((req?.toMs ?? 0) - (req?.fromMs ?? 0)).toBe(31 * 86_400_000);
    expect(screen.getByText(/of the last 31 days/)).toBeInTheDocument();
  });
});

describe('unit:log-page truth: the ends of a range are the query’s', () => {
  it('after opening the page, after Undo, and as they were compared', async () => {
    const s = await open('{app="a"} | json | took>100');
    const from = () => screen.getByRole('textbox', { name: 'took from' });
    const to = () => screen.getByRole('textbox', { name: 'took to' });
    expect(from()).toHaveValue('100');
    fireEvent.change(to(), { target: { value: '500' } });
    fireEvent.keyDown(to(), { key: 'Enter' });
    await flush();
    expect(queryOf(s)).toBe('{app="a"} | json | took>100 | took<=500');
    await answer(s);
    await undoKey();
    expect(to()).toHaveValue('');
    expect(from()).toHaveValue('100');
  });
});

describe('unit:log-page truth: long names', () => {
  it('are cut in the middle for the eye, and whole in the hint and for everybody else', async () => {
    const long = 'checkout-worker-67787c644c-5gtn6';
    await open(Q, false).then((s) =>
      answer(
        s,
        fieldsAnswer({
          fields: [
            logField('pod', 'label', [
              [long, 700],
              ['b', 300],
            ]),
          ],
          level: null,
        }),
      ),
    );
    const button = rowOf(new RegExp(`^pod ?${long}`));
    expect(button.querySelector('[data-end]')?.textContent).toBe('4c-5gtn6');
    const row = button.closest('[role="row"]') as Element;
    const point = () => fireEvent.pointerEnter(row, { pointerType: 'mouse' });
    // It has room.
    point();
    expect(screen.queryByText(long, { selector: '[role="tooltip"]' })).toBeNull();
    const begin = button.querySelector('[data-begin]') as Element;
    Object.defineProperty(begin, 'scrollWidth', { value: 200 });
    point();
    expect(screen.getByRole('tooltip')).toHaveTextContent(long);
    fireEvent.pointerLeave(row);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});

describe('unit:log-page truth: the places of the start', () => {
  const NAMES = ['shop', 'busy', 'quiet', 'later'];
  /** The start page with `NAMES`, once their counts are asked for. */
  const start = async (abs?: string) => {
    const s = await open(undefined, false, abs, NAMES);
    await s.begins[0]?.resolve(beginAnswer({ text: null, label: null, reason: 'refused' }));
    expect(await screen.findByRole('button', { name: 'shop' })).toBeInTheDocument();
    await flush();
    return s;
  };
  const place = (name: RegExp) => screen.getByRole('button', { name });

  it('get their numbers after their names, by one read, and each without says why', async () => {
    const s = await start();
    expect(s.places).toHaveLength(1);
    expect(s.logs).toHaveLength(0);
    expect(s.places[0]?.req).toMatchObject({ label: 'app' });
    await s.places[0]?.resolve(
      placesAnswer(
        { shop: [12_345, 16], busy: 'too_big', quiet: [0, 0], later: 'not_counted' },
        false,
      ),
    );
    expect(place(/^shop ?, 16 errors, 12.3k lines$/)).toHaveTextContent(/16.*12.3k$/);
    expect(place(/^busy ?, too many log streams to be counted$/)).toHaveTextContent(/too many$/);
    expect(place(/^quiet ?, no lines in this time$/)).toHaveTextContent(/0$/);
    expect(place(/^later ?, not counted yet$/)).toHaveTextContent(/–$/);
    expect(screen.getByText('Errors and lines in this time range')).toBeInTheDocument();
    // In whole words for the eye too.
    const said = async (name: RegExp, words: string) => {
      fireEvent.focus(place(name));
      expect(await screen.findByRole('tooltip')).toHaveTextContent(words);
      fireEvent.blur(place(name));
      expect(screen.queryByRole('tooltip')).toBeNull();
    };
    const matches = Object.getOwnPropertyDescriptor(Element.prototype, 'matches')?.value as (
      this: Element,
      selector: string,
    ) => boolean;
    const spy = vi.spyOn(Element.prototype, 'matches').mockImplementation(function (
      this: Element,
      selector,
    ) {
      return selector === ':focus-visible' || matches.call(this, selector);
    });
    await said(/^shop/, '16 errors in 12,345 lines');
    await said(/^busy/, 'Too many log streams to be counted');
    await said(/^quiet/, 'No lines in this time range');
    await said(/^later/, 'Not counted yet. It is when you come back or refresh.');
    spy.mockRestore();
    fireEvent.pointerOver(place(/^busy/), { pointerType: 'mouse' });
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Too many');
    fireEvent.pointerOut(place(/^busy/), { pointerType: 'mouse' });
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('the count is cancelled when a place is chosen', async () => {
    const s = await start();
    expect(s.places[0]?.signal?.aborted).toBe(false);
    await press('shop');
    expect(s.places[0]?.signal?.aborted).toBe(true);
  });

  it('a count that fails is said, and the places stay', async () => {
    const s = await start();
    await s.places[0]?.reject(new ApiError('unavailable', 'x'));
    expect(screen.getByText('The lines couldn’t be counted.')).toBeInTheDocument();
    expect(place(/^shop$/)).toBeEnabled();
  });

  it('numbers that are some minutes old say as of when', async () => {
    let now = W0 + HOUR;
    const clock = createClock(() => now);
    const s = scriptedLogsPageApi();
    s.api.logLabels = () => Promise.resolve({ values: ['app'] } as never);
    s.api.logLabelValues = () => Promise.resolve({ values: NAMES } as never);
    openLogs(logsUrl(undefined, '', 'demo', 'from=now-1h&to=now&refresh=off'), {
      api: s.api,
      clock,
    });
    await waitFor(() => {
      expect(s.begins).toHaveLength(1);
    });
    await s.begins[0]?.resolve(beginAnswer({ text: null, label: null, reason: 'refused' }));
    await waitFor(() => {
      expect(s.places).toHaveLength(1);
    });
    await s.places[0]?.resolve({ ...placesAnswer({ shop: [5, 0] }), asOf: now });
    expect(screen.getByText('Errors and lines in this time range')).toBeInTheDocument();
    const at = formatMoment(now, now, 'Europe/London');
    now += 6 * 60_000;
    act(() => {
      clock.tick();
    });
    await waitFor(() => {
      expect(s.places).toHaveLength(2);
    });
    await s.places[1]?.reject(new ApiError('unavailable', 'x'));
    expect(screen.getByText(`Errors and lines as of ${at}`)).toBeInTheDocument();
    expect(place(/^shop ?, 5 lines$/)).toBeEnabled();
  });

  it('aren’t counted over more than a day, and the page says so', async () => {
    const s = await start('from=now-2d&to=now&refresh=off');
    expect(s.places).toHaveLength(0);
    expect(screen.getByText('Lines are counted for a day at most.')).toBeInTheDocument();
  });

  it('aren’t counted for a query that was refused: they would be other numbers', async () => {
    const s = await open('{app=~".+"} |= "x"', false, undefined, NAMES);
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.reject(new ApiError('tooBroad', 'resolved 100001 streams'));
    expect(await screen.findByRole('button', { name: 'shop' })).toBeInTheDocument();
    await flush();
    expect(s.places).toHaveLength(0);
    expect(screen.queryByText('Errors and lines in this time range')).toBeNull();
  });
});

describe('unit:log-page truth: suggestions of values', () => {
  const ASKED = '{app="a"} | json | status="200"';
  const option = (name: RegExp) => screen.findByRole('option', { name });

  it('their counts are of their own sample, not of the page’s', async () => {
    const s = await open(ASKED);
    type('status:');
    await waitFor(() => {
      expect(s.values.some((v) => v.req.field === 'status')).toBe(true);
    });
    const read = s.values.find((v) => v.req.field === 'status');
    expect(read?.req.query).toBe('{app="a"} | json');
    await read?.resolve(
      values({ values: [{ value: '502', lines: 500 }], sample: sample(1000, 1_000_000) }),
    );
    // The page's sample has 5,000 lines in all: with that it would be 2,500.
    expect(await option(/502/)).toHaveTextContent(/500k$/);
  });

  it('those of the query before aren’t offered as this one’s', async () => {
    const s = await open(ASKED);
    type('status:');
    const reads = () => s.values.filter((v) => v.req.field === 'status');
    await waitFor(() => {
      expect(reads()).toHaveLength(1);
    });
    await reads()[0]?.resolve(values({ values: [{ value: '418', lines: 500 }] }));
    expect(await option(/418/)).toBeInTheDocument();
    await act(() =>
      s.router.navigate(
        `${s.router.state.location.pathname}${s.router.state.location.search}`.replace(
          /q=[^&]*/,
          `q=${encodeURIComponent('{app="a"} |= "z" | json | status="200"')}`,
        ),
      ),
    );
    await answer(s);
    type('status:');
    await waitFor(() => {
      expect(reads()).toHaveLength(2);
    });
    expect(screen.queryByRole('option', { name: /418/ })).toBeNull();
    await reads()[1]?.resolve(values({ values: [{ value: '404', lines: 5 }] }));
    expect(await option(/404/)).toBeInTheDocument();
  });
});

describe('unit:log-page truth: the text and the query are one', () => {
  it('the running query put into the box takes the place of what was typed', async () => {
    const s = await open(Q);
    setDraft('{app="a"} |= "typed"');
    type(Q);
    await enter();
    expect(queryOf(s)).toBe(Q);
    expect(textbox()).toHaveValue(Q);
    type('b');
    await enter();
    expect(queryOf(s)).toBe('{app="a"} |= "b"');
  });

  it('Undo has no queries of the tenant before', async () => {
    const s = await open(Q);
    type('b');
    await enter();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
    const to = (tenant: string, q: string) =>
      act(() =>
        s.router.navigate(
          `/t/${tenant}/query/logql${s.router.state.location.search}`.replace(
            /q=[^&]*/,
            `q=${encodeURIComponent(q)}`,
          ),
        ),
      );
    await to('sandbox', '{app="o"}');
    await flush();
    expect(textbox()).toHaveValue('{app="o"}');
    expect(chips()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
    await undoKey();
    expect(queryOf(s)).toBe('{app="o"}');
    // A step here is one again.
    type('c');
    await enter();
    expect(queryOf(s)).toBe('{app="o"} |= "c"');
    await undoKey();
    expect(queryOf(s)).toBe('{app="o"}');
  });
});
