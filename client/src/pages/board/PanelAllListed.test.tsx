/**
 * unit:all-listed (#888 A3f, SRF-017): a board whose variable's All is the values it lists. What each panel
 * sends, what it says when the list can't be sent or has no value, and that nothing is sent before that is known.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  type BoardVariable,
  type DataPanelSpec,
  type PanelQueryRef,
  type VariableValues,
} from '../../api/types';
import { StubApi } from '../../api/StubApi';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { wideUsesLoader } from '../../boards/wideLoader';
import { flush, openBoard, openMenu, ready, reqs, settled, show } from '../../test/boardPanelKit';
import { panelOf, panelState, stubBoard } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { seedWith } from '../../test/seeds';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  wideUsesLoader.reset();
  fakeEditorSource.data = F;
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  uninstallIntersectionObserver();
});

const POD: BoardVariable = {
  name: 'pod',
  label: 'Pod',
  kind: 'query',
  query: { lang: 'promql', text: 'label_values(up, pod)' },
  multi: true,
  includeAll: true,
  allMode: 'listed',
  default: ['$__all'],
  sort: 'none',
  refresh: 'load',
};
let y = 0;
const panel = (title: string, ...texts: string[]): DataPanelSpec => ({
  id: `p-${title.replace(/\W/g, '')}`,
  title,
  grid: { x: 0, y: 8 * y++, w: 6, h: 8 },
  ...(texts.length === 1
    ? { query: { lang: 'promql', text: texts[0] ?? '' } }
    : {
        queries: texts.map((text, i): PanelQueryRef => ({
          ref: (['A', 'B'] as const)[i] ?? 'C',
          lang: 'promql',
          text,
        })),
      }),
  vis: { kind: 'line' },
});
const pods = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i)}`);
const answer = (values: readonly string[], truncated = false): VariableValues => ({
  planned: { label: 'pod', match: 'up' },
  values,
  truncated,
});
const lists = (f: (label: string) => Promise<VariableValues>) =>
  vi
    .spyOn(StubApi.prototype, 'variableValues')
    .mockImplementation((_t, r) => f(/(\w+)\)$/.exec(r.query)?.[1] ?? ''));

async function open(panels: DataPanelSpec[], variables: BoardVariable[] = [POD]) {
  const t = openBoard([], {
    seed: seedWith({
      boards: [stubBoard('b-1', { title: 'Board', variables, panels, sections: [] })],
    }),
  });
  await ready(...panels.map((p) => p.title));
  show(...panels.map((p) => p.title));
  return t;
}
const state = (title: string, s: string) =>
  waitFor(() => {
    expect(panelState(title)).toBe(s);
  });
const note = (title: string) => panelOf(title).querySelector('[data-wide-note]');
const WIDE =
  'All of Pod is over 200 values: this panel takes every value of the label, listed or not.';

describe('unit:all-listed: what a panel sends', () => {
  it('the listed values, in one order; the chip says All', async () => {
    lists(() => Promise.resolve(answer(['b', 'a', 'c'])));
    const t = await open([panel('Up', 'up{pod=~"$pod"}'), panel('Not', 'up{pod!~"$pod"}')]);
    await settled(t, 'Up');
    await settled(t, 'Not');
    for (const r of reqs(t)) expect(r.vars).toEqual({ pod: { values: ['a', 'b', 'c'] } });
    expect(screen.getByRole('button', { name: 'Variable Pod: All' })).toBeInTheDocument();
    expect(note('Up')).toBeNull();
  });

  it('without the setting, the pattern, whatever is listed', async () => {
    const { allMode, ...plain } = POD;
    expect(allMode).toBe('listed');
    lists(() => new Promise(() => undefined));
    const t = await open([panel('Up', 'up{pod!~"$pod"}')], [plain]);
    await settled(t, 'Up');
    for (const r of reqs(t)) expect(r.vars).toEqual({ pod: { all: '.*' } });
  });

  it('200 values are sent; 201 as every value of the label, and each panel says so', async () => {
    lists(() => Promise.resolve(answer(pods(200))));
    const t = await open([panel('Up', 'up{pod=~"$pod"}')]);
    await settled(t, 'Up');
    expect(reqs(t)[0]?.vars).toEqual({ pod: { values: pods(200).sort() } });
    cleanup();
    lists(() => Promise.resolve(answer(pods(201))));
    const load = vi.spyOn(wideUsesLoader, 'load');
    const w = await open([
      panel('Up', 'up{pod=~"$pod"}'),
      panel('Both', 'a{pod=~"$pod"}', 'b'),
      panel('Other', 'up'),
    ]);
    await settled(w, 'Up');
    await settled(w, 'Both');
    await settled(w, 'Other');
    expect(load).toHaveBeenCalled();
    for (const r of reqs(w).filter((x) => x.query.includes('$pod')))
      expect(r.vars).toEqual({ pod: { all: '.+' } });
    expect(note('Up')).toHaveTextContent(/^Every value of Pod$/);
    expect(note('Up')).toHaveAccessibleName(WIDE);
    expect(note('Both')).toHaveTextContent(/^Every value of Pod$/);
    expect(note('Both')).toHaveAccessibleName(WIDE);
    expect(note('Other')).toBeNull();
  });

  it('a list that the server cut says so without a number', async () => {
    lists(() => Promise.resolve(answer(['a', 'b'], true)));
    const t = await open([panel('Up', 'up{pod=~"$pod"}')]);
    await settled(t, 'Up');
    expect(reqs(t)[0]?.vars).toEqual({ pod: { all: '.+' } });
    expect(note('Up')?.getAttribute('title')).toMatch(
      /^All of Pod is too long a list to send: this panel/,
    );
  });

  it('201 values with a use that isn’t whole: too many, and no request', async () => {
    lists(() => Promise.resolve(answer(pods(201))));
    const log = (title: string, text: string): DataPanelSpec => ({
      ...panel(title, ''),
      query: { lang: 'logql', text },
    });
    const logs = vi.spyOn(StubApi.prototype, 'queryLogs');
    const titles = ['Not', 'Part', 'Equal', 'Line'];
    const t = await open([
      panel('Not', 'up{pod!~"$pod"}'),
      panel('Part', 'up{pod=~"$pod:9100"}'),
      panel('Equal', 'up{pod="$pod"}'),
      log('Line', 'count_over_time({a="1"} |~ "$pod" [1m])'),
    ]);
    for (const title of titles) {
      await state(title, 'variableTooMany');
      expect(panelOf(title)).toHaveTextContent('Too many values selected for Pod');
      expect(note(title)).toBeNull();
    }
    await flush();
    expect(reqs(t)).toEqual([]);
    expect(logs).not.toHaveBeenCalled();
    await openMenu(t, 'Not');
    const add = await screen.findByRole('menuitem', { name: /Add alert/ });
    expect(add).toHaveAttribute('aria-disabled', 'true');
    expect(add).toHaveTextContent('All of a variable is too many values for a rule');
  });

  it('one use in another query of the panel refuses them all', async () => {
    lists(() => Promise.resolve(answer(pods(201))));
    const t = await open([panel('Two', 'a{pod=~"$pod"}', 'b{pod!~"$pod"}')]);
    await state('Two', 'variableTooMany');
    await flush();
    expect(reqs(t)).toEqual([]);
  });

  it('nothing goes out unchecked: Loading until the check is there, too many without it', async () => {
    lists(() => Promise.resolve(answer(pods(201))));
    const real = await import('../../boards/wideUses');
    let come: () => void = () => undefined;
    wideUsesLoader.reset(
      () =>
        new Promise((r) => {
          come = () => {
            r(real.wideUse);
          };
        }),
    );
    const t = await open([panel('Up', 'up{pod=~"$pod"}')]);
    await screen.findByRole('button', { name: 'Variable Pod: All' });
    await flush();
    expect(panelState('Up')).toBe('loading');
    expect(reqs(t)).toEqual([]);
    come();
    await settled(t, 'Up');
    cleanup();
    wideUsesLoader.reset(() => Promise.reject(new Error('gone')));
    const f = await open([panel('Up', 'up{pod=~"$pod"}')]);
    await state('Up', 'variableTooMany');
    expect(reqs(f)).toEqual([]);
  });
});

describe('unit:all-listed: loading, failed, empty', () => {
  it('only the panels that use it wait for the list', async () => {
    let come: (v: VariableValues) => void = () => undefined;
    lists(
      () =>
        new Promise((r) => {
          come = r;
        }),
    );
    const t = await open([panel('Up', 'up{pod=~"$pod"}'), panel('Other', 'up')]);
    await settled(t, 'Other');
    await flush();
    expect(panelState('Up')).toBe('loading');
    expect(reqs(t).filter((r) => r.query.includes('$pod'))).toEqual([]);
    come(answer(['a']));
    await settled(t, 'Up');
    expect(reqs(t).at(-1)?.vars).toEqual({ pod: { values: ['a'] } });
  });

  it('a text says All, whatever the list does', async () => {
    lists(() => new Promise(() => undefined));
    const text = {
      id: 'p-text',
      title: 'About',
      grid: { x: 6, y: 0, w: 6, h: 4 },
      vis: { kind: 'text', options: { mode: 'markdown', content: 'Pods: $pod' } },
    } as const;
    openBoard([], {
      seed: seedWith({
        boards: [
          stubBoard('b-1', { title: 'Board', variables: [POD], panels: [text], sections: [] }),
        ],
      }),
    });
    expect(await screen.findByText('Pods: All')).toBeInTheDocument();
  });

  it('failed: asks for a value, and never the pattern', async () => {
    lists(() => Promise.reject(new ApiError('unavailable', 'down')));
    const t = await open([panel('Up', 'up{pod=~"$pod"}')]);
    await state('Up', 'variable');
    await flush();
    expect(reqs(t)).toEqual([]);
  });

  it('no value: No data with the reason, nothing sent, and no alert', async () => {
    lists(() => Promise.resolve(answer([])));
    const own = panel('Own', 'up{pod=~"$pod"}');
    const t = await open([
      panel('Up', 'up{pod=~"$pod"}'),
      { ...own, vis: { kind: 'stat', fields: { defaults: { noValue: '0' } } } },
      { ...panel('Table', 'up{pod=~"$pod"}'), vis: { kind: 'table' } },
    ]);
    for (const title of ['Up', 'Own', 'Table']) {
      await state(title, 'noData');
      expect(panelOf(title)).toHaveTextContent('No data');
      expect(panelOf(title)).toHaveTextContent('Pod has no values in this time range');
    }
    await flush();
    expect(reqs(t)).toEqual([]);
    expect(t.instant).not.toHaveBeenCalled();
    await openMenu(t, 'Up');
    const add = await screen.findByRole('menuitem', { name: /Add alert/ });
    expect(add).toHaveAttribute('aria-disabled', 'true');
    expect(add).toHaveTextContent('there is nothing to watch');
    await t.user.keyboard('{Escape}');
    await t.user.click(screen.getByRole('button', { name: 'Variable Pod: All' }));
    const d = await screen.findByRole('dialog', { name: 'Variable Pod' });
    expect(within(d).getByText('Pod has no values in this time range')).toBeInTheDocument();
  });

  it('a fault or a list still out goes before no value', async () => {
    const JOB: BoardVariable = {
      ...POD,
      name: 'job',
      label: 'Job',
      query: { lang: 'promql', text: 'label_values(up, job)' },
    };
    let fail: (e: Error) => void = () => undefined;
    lists((label) =>
      label === 'pod'
        ? Promise.resolve(answer([]))
        : new Promise((_, r) => {
            fail = r;
          }),
    );
    await open(
      [
        panel('One', 'up{pod=~"$pod", job=~"$job"}'),
        panel('Two', 'a{pod=~"$pod"}', 'b{job=~"$job"}'),
      ],
      [POD, JOB],
    );
    await flush();
    expect([panelState('One'), panelState('Two')]).toEqual(['loading', 'loading']);
    fail(new ApiError('unavailable', 'down'));
    await state('One', 'variable');
    await state('Two', 'variable');
  });

  it('a variable that waits for an empty one: the panel names the empty one', async () => {
    const C: BoardVariable = {
      ...POD,
      name: 'c',
      label: 'Container',
      query: { lang: 'promql', text: 'label_values(x{pod=~"$pod"}, c)' },
    };
    const values = lists(() => Promise.resolve(answer([])));
    const t = await open([panel('Up', 'up{c=~"$c"}')], [POD, C]);
    await state('Up', 'noData');
    expect(panelOf('Up')).toHaveTextContent('Pod has no values in this time range');
    expect(values).toHaveBeenCalledTimes(1);
    expect(reqs(t)).toEqual([]);
    await openMenu(t, 'Up');
    expect(await screen.findByRole('menuitem', { name: /Add alert/ })).toHaveTextContent(
      'there is nothing to watch',
    );
  });

  it('a list too long for another variable’s query: the panel, its menu and the picker name it', async () => {
    const C: BoardVariable = {
      ...POD,
      name: 'c',
      label: 'Container',
      query: { lang: 'promql', text: 'label_values(x{pod!~"$pod"}, c)' },
    };
    const values = lists(() => Promise.resolve(answer(pods(200).map((p) => p + 'x'.repeat(45)))));
    const t = await open([panel('Up', 'up{c=~"$c"}')], [POD, C]);
    await state('Up', 'variableTooMany');
    expect(panelOf('Up')).toHaveTextContent('Too many values selected for Pod');
    expect(values).toHaveBeenCalledTimes(1);
    await openMenu(t, 'Up');
    expect(await screen.findByRole('menuitem', { name: /Add alert/ })).toHaveTextContent(
      'All of a variable is too many values for a rule',
    );
    await t.user.keyboard('{Escape}');
    await t.user.click(screen.getByRole('button', { name: /^Variable Container: / }));
    const d = await screen.findByRole('dialog', { name: 'Variable Container' });
    expect(
      within(d).getByText(/^All of Pod is too long for the query of this list\. Pick/),
    ).toBeInTheDocument();
  });

  it('a query that is too long with all values names the variable', async () => {
    lists(() => Promise.resolve(answer(pods(200))));
    vi.spyOn(StubApi.prototype, 'queryRange').mockRejectedValue(
      new ApiError('queryTooLong', 'too long'),
    );
    await open([panel('Up', 'up{pod=~"$pod"}'), panel('Other', 'up')]);
    await state('Up', 'refused');
    await state('Other', 'refused');
    expect(panelOf('Up')).toHaveTextContent('With all values of Pod this query is over 64 KiB');
    expect(panelOf('Other')).toHaveTextContent('Shorten it.');
  });
});
