/**
 * A minimum step and data intervals on a board (#888, ADR-0092): what is sent, what a variable in a
 * setting does, what the panel says, and the editor's two fields.
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import type { BoardVariable, DataPanelSpec, PanelQueryRef } from '../../api/types';
import { StubApi } from '../../api/StubApi';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import {
  ABS,
  editorInEdit,
  flush,
  openBoard,
  openMenu,
  preview,
  ready,
  reqs,
  settled,
  show,
  type Opts,
} from '../../test/boardPanelKit';
import { panelOf, panelState, stubBoard } from '../../test/boardTestKit';
import { seedWith } from '../../test/seeds';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});
afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
  uninstallIntersectionObserver();
});

const TEXT = 'sum(rate(x[$__rate_interval]))';
const line = (o: Partial<DataPanelSpec> & { interval?: string } = {}): DataPanelSpec => {
  const { interval, ...rest } = o;
  return {
    id: 'p-1',
    title: 'Rate',
    grid: { x: 0, y: 0, w: 6, h: 8 },
    ...(rest.queries === undefined
      ? {
          query: {
            lang: 'promql',
            text: TEXT,
            ...(interval === undefined ? {} : { dataInterval: interval }),
          },
        }
      : {}),
    vis: { kind: 'line' },
    ...rest,
  };
};
const open = (p: DataPanelSpec, variables: readonly BoardVariable[] = [], o: Opts = {}) =>
  openBoard([], {
    ...o,
    seed: seedWith({
      boards: [
        stubBoard('b-1', {
          title: 'Board',
          ...(variables.length === 0 ? {} : { variables: [...variables] }),
          panels: [p],
          sections: [],
        }),
      ],
    }),
  });
const custom = (values: string[], o: Partial<BoardVariable> = {}): BoardVariable => ({
  name: 'res',
  label: '',
  kind: 'custom',
  values,
  multi: false,
  includeAll: false,
  sort: 'none',
  ...o,
});
const listed: BoardVariable = {
  name: 'res',
  label: '',
  kind: 'query',
  query: { lang: 'promql', text: 'label_values(up, res)' },
  multi: false,
  includeAll: false,
  sort: 'none',
  refresh: 'load',
};
const note = () => panelOf('Rate').querySelector('[data-step-note]');

describe('unit:min-step: what a panel sends', () => {
  it('without the settings, the members of before and no other', async () => {
    const t = open(line());
    await ready('Rate');
    show('Rate');
    await settled(t, 'Rate');
    for (const r of reqs(t)) {
      expect(Object.keys(r).sort()).toEqual(
        ['fromMs', 'priority', 'query', 'rate', 'stepMs', 'toMs', 'vars', 'widthPx'].filter(
          (k) => k in r || k !== 'priority',
        ),
      );
      expect(r.stepMs).toBe(15_000);
    }
    expect(note()).toBeNull();
  });

  it('one step for every query, and each its own window; the expression the largest', async () => {
    const queries: PanelQueryRef[] = [
      { ref: 'A', lang: 'promql', text: 'a', dataInterval: '1m' },
      { ref: 'B', lang: 'promql', text: 'b' },
      { ref: 'C', lang: 'expression', text: 'A / B' },
    ];
    const t = open(line({ queries, minStep: '2m' }));
    await ready('Rate');
    show('Rate');
    await waitFor(() => {
      expect(new Set(reqs(t).map((r) => r.query)).size).toBe(3);
    });
    const sent = new Map(reqs(t).map((r) => [r.query, r]));
    expect([...sent.values()].map((r) => r.stepMs)).toEqual([120_000, 120_000, 120_000]);
    expect(sent.get('a')?.scrapeMs).toBe(60_000);
    expect(sent.get('b')).not.toHaveProperty('scrapeMs');
    expect(sent.get('(a\n) / (b\n)')?.scrapeMs).toBe(60_000);
  });

  it('a baseline and an instant query have them too', async () => {
    const t = open(
      line({
        interval: '5m',
        vis: { kind: 'stat', options: { queryType: 'instant', baselineOffset: '1d' } },
      }),
    );
    await ready('Rate');
    show('Rate');
    await waitFor(() => {
      expect(t.instant.mock.calls.length).toBe(2);
    });
    for (const [, r] of t.instant.mock.calls)
      expect(r).toMatchObject({ stepMs: 300_000, scrapeMs: 300_000 });
  });

  it('a log query sends its least step; the volume has neither', async () => {
    const logs = vi.spyOn(StubApi.prototype, 'queryLogs');
    const volume = vi.spyOn(StubApi.prototype, 'queryVolume');
    const query = { lang: 'logql', text: '{app="x"}', dataInterval: '1m' } as const;
    open(line({ query, vis: { kind: 'bars' } }));
    await ready('Rate');
    show('Rate');
    await waitFor(() => {
      expect(volume).toHaveBeenCalled();
      expect(logs).toHaveBeenCalled();
    });
    expect(logs.mock.calls[0]?.[1]).toMatchObject({ minStepMs: 60_000, scrapeMs: 60_000 });
    expect(volume.mock.calls[0]?.[1]).not.toHaveProperty('minStepMs');
    expect(volume.mock.calls[0]?.[1]).not.toHaveProperty('scrapeMs');
    cleanup();
    logs.mockClear();
    open(line({ query, vis: { kind: 'auto' } }));
    await ready('Rate');
    show('Rate');
    await waitFor(() => {
      expect(logs).toHaveBeenCalled();
    });
    expect(logs.mock.calls[0]?.[1]).toMatchObject({ minStepMs: 60_000, scrapeMs: 60_000 });
  });
});

describe('unit:min-step: a variable in a setting', () => {
  it('its value is the setting, and it is not sent with a query that does not name it', async () => {
    const t = open(line({ interval: '$res' }), [custom(['1m', '5m'])], {
      search: `${ABS}&var-res=5m`,
    });
    await ready('Rate');
    show('Rate');
    await settled(t, 'Rate');
    for (const r of reqs(t))
      expect(r).toMatchObject({ stepMs: 300_000, scrapeMs: 300_000, vars: {} });
    expect(note()).toBeNull();
  });

  it.each([
    ['auto', custom(['auto'])],
    ['10s', custom(['10s'])],
    ['All', custom(['1m', '5m'], { includeAll: true, default: ['$__all'] })],
  ])('%s: the width decides, and the header says so', async (_, v) => {
    const t = open(line({ interval: '${res}' }), [v]);
    await ready('Rate');
    show('Rate');
    await settled(t, 'Rate');
    for (const r of reqs(t)) {
      expect(r.stepMs).toBe(15_000);
      expect(r).not.toHaveProperty('scrapeMs');
    }
    expect(note()?.textContent).toBe(
      '$res isn’t a duration from 15 s to 1 d: the step follows the width',
    );
  });

  it('loading: Loading, and nothing is sent until its value is there', async () => {
    let answer: (values: string[]) => void = () => undefined;
    vi.spyOn(StubApi.prototype, 'variableValues').mockImplementation(
      () =>
        new Promise((res) => {
          answer = (values) => {
            res({ planned: { label: 'res', match: 'up' }, values, truncated: false });
          };
        }),
    );
    const t = open(line({ minStep: '$res' }), [listed]);
    await ready('Rate');
    show('Rate');
    await flush();
    expect(panelState('Rate')).toBe('loading');
    expect(reqs(t)).toEqual([]);
    answer(['2m']);
    await settled(t, 'Rate');
    for (const r of reqs(t)) expect(r.stepMs).toBe(120_000);
  });

  it('failed or unset: its state, no request, and no alert can be made', async () => {
    vi.spyOn(StubApi.prototype, 'variableValues').mockRejectedValue(
      new ApiError('unavailable', 'down'),
    );
    const t = open(line({ minStep: '$res' }), [listed]);
    await ready('Rate');
    show('Rate');
    await waitFor(() => {
      expect(panelState('Rate')).toBe('variable');
    });
    expect(panelOf('Rate').textContent).toContain('res');
    expect(reqs(t)).toEqual([]);
    await openMenu(t, 'Rate');
    expect(await screen.findByRole('menuitem', { name: /Add alert/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    cleanup();
    // One the board doesn't define has a chip of its own, as one in a query.
    const u = open(line({ minStep: '$other' }));
    await ready('Rate');
    show('Rate');
    await waitFor(() => {
      expect(panelState('Rate')).toBe('variable');
    });
    expect(reqs(u)).toEqual([]);
  });
});

describe('unit:min-step: the editor', () => {
  it('both fields go to the draft on Enter or as focus leaves, and the step is said', async () => {
    const t = open(line());
    await ready('Rate');
    show('Rate');
    await settled(t, 'Rate');
    const d = await editorInEdit(t, 'Rate');
    const now = () => d.querySelector('[data-step-now]')?.textContent;
    await waitFor(() => {
      expect(now()).toBe('Now one point per 15s');
    });
    const interval = within(d).getByRole('textbox', { name: 'Data interval' });
    // What each is for, with an example, read with the field.
    expect(interval).toHaveAccessibleDescription(/How often this data arrives.*enter 1m/);
    expect(within(d).getByRole('textbox', { name: 'Minimum step' })).toHaveAccessibleDescription(
      /at least this far apart.*for example 5m/,
    );
    const before = reqs(t).length;
    await t.user.type(interval, '1m');
    expect(reqs(t).length).toBe(before);
    await t.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(reqs(t).at(-1)).toMatchObject({ stepMs: 60_000, scrapeMs: 60_000 });
      expect(now()).toBe('Now one point per 1m');
    });
    const min = within(d).getByRole('textbox', { name: 'Minimum step' });
    await t.user.type(min, '5m');
    await t.user.tab();
    await waitFor(() => {
      expect(reqs(t).at(-1)).toMatchObject({ stepMs: 300_000, scrapeMs: 60_000 });
      expect(now()).toBe('Now one point per 5m');
    });
    // Not a duration: said at the field, and the step is the interval's again.
    await t.user.clear(min);
    await t.user.type(min, '10s{Enter}');
    await waitFor(() => {
      expect(min).toHaveAccessibleDescription(/Enter a time from 15s to 1d/);
      expect(now()).toBe('Now one point per 1m');
    });
    // Emptied: the keys are gone and the requests are those of before.
    await t.user.clear(min);
    await t.user.clear(interval);
    await t.user.tab();
    await waitFor(() => {
      expect(now()).toBe('Now one point per 15s');
    });
    expect(preview(d)).toBeInTheDocument();
  });

  it('an edit of the query, its language or its other settings keeps them', async () => {
    const queries: PanelQueryRef[] = [
      { ref: 'A', lang: 'promql', text: 'topk(3, a)', dataInterval: '1m', legendFormat: 'x' },
      { ref: 'B', lang: 'promql', text: 'b' },
    ];
    const save = vi.spyOn(StubApi.prototype, 'saveBoard');
    const t = open(line({ queries, minStep: '2m' }));
    await ready('Rate');
    show('Rate');
    await openEditor(t);
    const d = screen.getByRole('dialog', { name: 'Edit panel' });
    const legend = within(d).getByRole('textbox', { name: 'Legend name A' });
    await t.user.clear(legend);
    await t.user.click(within(d).getByRole('button', { name: 'Remove B' }));
    await t.user.click(within(d).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit panel' })).toBeNull();
    });
    await t.user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(save).toHaveBeenCalled();
    });
    const spec = save.mock.calls.at(-1)?.[3];
    expect(spec?.panels[0]).toMatchObject({
      minStep: '2m',
      query: { lang: 'promql', text: 'topk(3, a)', dataInterval: '1m' },
    });
  });
});

async function openEditor(t: ReturnType<typeof open>): Promise<void> {
  await t.user.click(await screen.findByRole('button', { name: 'Edit board' }));
  await screen.findByRole('button', { name: 'Done' });
  await openMenu(t, 'Rate');
  await t.user.click(await screen.findByRole('menuitem', { name: 'Edit panel' }));
  await screen.findByRole('dialog', { name: 'Edit panel' });
}
