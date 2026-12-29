// unit:log-page truth (SRF-035, SRF-081, T09 §4.10): a number belongs to the query and time that show, is marked as old, or
// isn't there; Undo and typing lose nothing; a button that is offered works.
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogFieldValuesResult, LogSample } from '../../api/logFields';
import { ApiError } from '../../api/types';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { logFrame } from '../../test/logFrames';
import {
  answer,
  box,
  chips,
  enter,
  grid,
  open,
  press,
  queryOf,
  type,
  undoKey,
  type Opened,
} from '../../test/logPageSteps';
import {
  fieldsAnswer,
  flush,
  installLogsLayout,
  logField,
  page,
  rowsOf,
  seriesAnswer,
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
    await press(/^status ?2 values$/, grid());
    await waitFor(() => {
      expect(s.values.some((v) => v.req.field === 'status')).toBe(true);
    });
    await s.values
      .find((v) => v.req.field === 'status')
      ?.resolve(values({ values: [{ value: '200', lines: 70_000 }], exact: true, lines: null }));
    expect(
      screen.getByText('Counted in all lines, without what is asked of it'),
    ).toBeInTheDocument();
    expect(rowOf(/^status ?200 ?, ?70k ?, asked for$/)).toBeInTheDocument();
  });

  it('the level says that its counts are without its filter', async () => {
    await open(ASKED);
    expect(within(grid()).getByText('Counted without the level filter')).toBeInTheDocument();
  });
});

describe('unit:log-page truth: what is of another question is marked', () => {
  it('the counts of the level, until those of the new query are there', async () => {
    const s = await open(Q);
    await waitFor(() => {
      expect(s.values).toHaveLength(1);
    });
    await s.values[0]?.resolve(values({ exact: true, lines: 952 }));
    expect(old(rowOf(/^level ?info/))).toBe(false);
    await press('Only status 502', grid());
    await answer(s);
    await waitFor(() => {
      expect(s.values).toHaveLength(2);
    });
    expect(old(rowOf(/^level ?info/))).toBe(true);
    await s.values[1]?.resolve(values({ exact: true, lines: 20 }));
    expect(old(rowOf(/^level ?info/))).toBe(false);
  });

  it('an opened field drops its note as well', async () => {
    const s = await open(Q);
    const calls = () => s.values.filter((v) => v.req.field === 'status');
    await press(/^status ?2 values$/, grid());
    await waitFor(() => {
      expect(calls()).toHaveLength(1);
    });
    const counted = { values: [{ value: '200', lines: 5 }], exact: true, lines: 5 };
    await calls()[0]?.resolve(values(counted));
    expect(screen.getByText('Counted in all 5 lines')).toBeInTheDocument();
    type('x');
    await enter();
    await answer(s);
    await waitFor(() => {
      expect(calls()).toHaveLength(2);
    });
    expect(screen.queryByText('Counted in all 5 lines')).toBeNull();
    expect(screen.getByText('Counting all lines…')).toBeInTheDocument();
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
    await act(() => s.router.navigate('/t/demo/boards'));
    await act(() => s.router.navigate('/t/demo/query/logql'));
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
    await press('Remove “contains “b””');
    expect(queryOf(s)).toBe(Q);
    fireEvent.keyDown(document.body, { key: '=', code: 'Equal' });
    await flush();
    await undoKey();
    expect(queryOf(s)).toBe('{app="a"} |= "b"');
    await undoKey();
    expect(queryOf(s)).toBe(Q);
    await undoKey();
    expect(queryOf(s)).toBe(Q);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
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
    expect(chips()).toContain('contains “y”');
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
  it('are cut in the middle for the eye, and whole for everybody else', async () => {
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
    expect(button.closest('[role="row"]')?.querySelector('[data-whole]')?.textContent).toBe(long);
  });
});

describe('unit:log-page truth: the places of the start', () => {
  it('get their errors and lines after their names, and none where they aren’t known', async () => {
    const s = await open(undefined);
    expect(await screen.findByRole('button', { name: 'shop' })).toBeInTheDocument();
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    const answered = seriesAnswer([5, 1200, 34]);
    const [frame] = answered.series;
    if (frame === undefined) throw new Error('no series');
    await s.logs[0]?.resolve({
      ...answered,
      series: [
        { ...frame, labels: { app: 'shop', level: 'info' } },
        { ...frame, labels: { app: 'shop', level: 'error' }, values: Float64Array.of(9, 0, 16) },
      ],
    });
    expect(screen.getByRole('button', { name: /^shop ?, 16 errors, 1,250 lines$/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'a' })).toBeInTheDocument();
    expect(screen.getByText('Errors and lines in this time range')).toBeInTheDocument();
  });

  it('aren’t counted over more than a day', async () => {
    const s = await open(undefined, false, 'from=now-2d&to=now&refresh=off');
    expect(await screen.findByRole('button', { name: 'shop' })).toBeInTheDocument();
    await flush();
    expect(s.logs).toHaveLength(0);
  });
});
