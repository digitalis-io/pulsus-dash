// unit:logs-open (T07-042, T09-030): nothing has to be chosen first. The page opens with the lines of everything, and what a
// person does at once waits for that query.
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import {
  answer,
  box,
  enter,
  lines,
  open,
  press,
  queryOf,
  type,
  undoKey,
} from '../../test/logPageSteps';
import {
  beginAnswer,
  flush,
  installLogsLayout,
  listItems,
  runKey,
  setDraft,
  textbox,
} from '../../test/logsPageKit';

vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

const ALL = '{app=~".+", app!="edge"}';
let restoreLayout: () => void = () => undefined;
beforeEach(() => {
  installResizeObserver();
  restoreLayout = installLogsLayout();
});
afterEach(() => {
  restoreLayout();
  vi.useRealTimers();
});

const addText = async (text: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Text' }));
  const field = screen.getByRole('textbox', { name: 'Text to look for' });
  fireEvent.change(field, { target: { value: text } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await flush();
};
const opened = async () => {
  const s = await open(undefined);
  await s.begins[0]?.resolve(beginAnswer());
  await answer(s);
  return s;
};

describe('unit:logs-open', () => {
  it('opens with the newest lines, the volume and the fields of everything, and says which', async () => {
    const s = await open(undefined);
    expect(screen.queryByRole('heading', { name: /look/ })).toBeNull();
    await s.begins[0]?.resolve(beginAnswer());
    expect(queryOf(s)).toBe(ALL);
    expect(textbox()).toHaveValue(ALL);
    await answer(s);
    expect(s.logs.map((l) => l.req.query)).toEqual([ALL]);
    expect(s.volume.at(-1)?.req.query).toBe(ALL);
    expect(s.fields.at(-1)?.req.query).toBe(ALL);
    await waitFor(() => {
      expect(listItems()).toHaveLength(3);
    });
    expect(screen.getByText(/^Lines with app/)).toHaveTextContent('The source can’t say');
    expect(
      screen.getByText(
        'Without edge, about 40 % of the log data: too many streams to read together.',
      ),
    ).toBeInTheDocument();
    // Nothing of one's own to clear, and no step.
    expect(screen.queryByRole('button', { name: 'Clear' })?.hasAttribute('disabled')).not.toBe(
      false,
    );
  });

  it('a text before the query is there waits, and runs with it', async () => {
    const s = await open(undefined);
    await addText('timeout');
    expect(queryOf(s)).toBeNull();
    expect(lines()).toEqual(['contains timeout']);
    await s.begins[0]?.resolve(beginAnswer());
    await flush();
    expect(queryOf(s)).toBe(`${ALL} |= "timeout"`);
    expect(lines()).toEqual(['contains timeout']);
  });

  it('so do words in the box, those that may be fields a little longer', async () => {
    const s = await open(undefined);
    type('slow status:502');
    await enter();
    expect(box()).toHaveValue('slow status:502');
    await s.begins[0]?.resolve(beginAnswer());
    await flush();
    expect(queryOf(s)).toBe(`${ALL} |= "slow"`);
    await answer(s);
    await waitFor(() => {
      expect(queryOf(s)).toBe(`${ALL} |= "slow" | json | status="502"`);
    });
    expect(box()).toHaveValue('');
  });

  it('the first label takes the place of what was set, and Clear goes back to everything', async () => {
    const s = await opened();
    type('pod:x timeout');
    await enter();
    expect(queryOf(s)).toMatch(/timeout/);
    setDraft('{pod="x"} |= "timeout"');
    runKey();
    await flush();
    await press('Clear');
    expect(queryOf(s)).toBe(ALL);
    expect(textbox()).toHaveValue(ALL);
    expect(s.begins).toHaveLength(1);
    await undoKey();
    expect(queryOf(s)).toBe('{pod="x"} |= "timeout"');
  });

  it.each(['|= "x"', '{}'])(
    '%s typed: it stays, the controls work, and Undo has it',
    async (typed) => {
      const s = await open(undefined);
      setDraft(typed);
      await s.begins[0]?.resolve(beginAnswer());
      expect(queryOf(s)).toBe(ALL);
      expect(textbox()).toHaveValue(typed);
      await addText('y');
      const all = typed === '{}' ? ALL : `${ALL} ${typed}`;
      expect(queryOf(s)).toBe(`${all} |= "y"`);
      expect(textbox()).toHaveValue(`${all} |= "y"`);
      await undoKey();
      expect(textbox()).toHaveValue(typed);
    },
  );

  it('run without a place, the source’s answer has a way out; emptied, it is everything', async () => {
    const s = await opened();
    setDraft('|= "x"');
    runKey();
    await waitFor(() => {
      expect(s.logs).toHaveLength(2);
    });
    await s.logs[1]?.reject(new ApiError('queryInvalid', 'no selector'));
    await press('Look in everything');
    expect(queryOf(s)).toBe(`${ALL} |= "x"`);
    setDraft('');
    runKey();
    await flush();
    expect(queryOf(s)).toBe(ALL);
    expect(textbox()).toHaveValue(ALL);
  });

  it('another range has its own query for everything; one that was changed stays', async () => {
    const s = await opened();
    const to = async (from: string) => {
      const at = new URLSearchParams(s.router.state.location.search);
      at.set('from', from);
      await s.router.navigate(`/t/demo/query/logql?${at.toString()}`);
      await flush();
    };
    await to('2026-01-02T00:00:00.000Z');
    await waitFor(() => {
      expect(s.begins).toHaveLength(2);
    });
    await s.begins[1]?.resolve(beginAnswer({ text: '{pod=~".+"}', label: 'pod', without: [] }));
    expect(queryOf(s)).toBe('{pod=~".+"}');
    await addText('x');
    await to('2026-01-03T00:00:00.000Z');
    await waitFor(() => {
      expect(s.begins).toHaveLength(3);
    });
    await s.begins[2]?.resolve(beginAnswer());
    expect(queryOf(s)).toBe('{pod=~".+"} |= "x"');
  });

  it('asks again while more follows, and takes what comes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open(undefined, false);
    await s.begins[0]?.resolve(beginAnswer({ pending: true, without: [{ value: 'edge' }] }));
    expect(
      screen.getByText('Without edge: too many streams to read together.'),
    ).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(2100);
    await waitFor(() => {
      expect(s.begins).toHaveLength(2);
    });
    await s.begins[1]?.resolve(beginAnswer({ covers: 'some', without: [{ value: 'edge' }] }));
    expect(screen.getByText(/There are also lines without app$/)).toBeInTheDocument();
    expect(screen.getByText(/^Without edge, how much isn’t known:/)).toBeInTheDocument();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.begins).toHaveLength(2);
  });

  it('too late or refused: said, with another try and values to choose from', async () => {
    const s = await open(undefined);
    await s.begins[0]?.resolve(beginAnswer({ text: null, label: null, reason: 'slow' }));
    expect(
      screen.getByRole('heading', { name: 'The source didn’t answer in time' }),
    ).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'shop' })).toBeInTheDocument();
    await press('Try again');
    expect(s.begins[1]?.req.retry).toBe(true);
    await s.begins[1]?.resolve(beginAnswer());
    expect(queryOf(s)).toBe(ALL);
  });

  it('too many streams: the value that is too large can be left out', async () => {
    const s = await open('{app=~".+"} |= "x"', false);
    await s.begins[0]?.resolve(beginAnswer());
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.reject(new ApiError('tooBroad', 'resolved 100001 streams'));
    await press('Leave out edge');
    expect(queryOf(s)).toBe(`${ALL} |= "x"`);
  });

  it('a query with a place asks for nothing more', async () => {
    const s = await open('{app="a"}');
    expect(s.begins).toHaveLength(0);
  });

  it('an alert made of it says what it leaves out', async () => {
    const s = await opened();
    await press('Create alert');
    await waitFor(() => {
      expect(s.router.state.location.pathname).toMatch(/rules\/new$/);
    });
    expect(
      await screen.findByText(/^Without edge, about 40 % of the log data/),
    ).toBeInTheDocument();
  });
});
