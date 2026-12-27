/**
 * The bar chart in the panel editor (plan #173 Part 3b §4.5; T22 §6.1): Bar chart is an enabled
 * kind with its options field (no Legend), a reducer edit is in the draft, a kind change keeps only
 * valid values, a stored pie stays a disabled option, and an `auto` draft previews with the
 * boards' default set (T22 §4.5, owner).
 */
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type DataPanelSpec } from '../../api/types';
import { fieldMessage } from '../../boards/fieldMessages';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import {
  editorInEdit,
  openBoard,
  preview,
  ready,
  settled,
  show,
  type Board,
} from '../../test/boardPanelKit';
import { panel } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { R_A, rangeByVersion } from '../../test/rangeFixtures';
import { seriesResult } from '../../test/logFrames';
import type { VisSpec } from '../../engine/api';
import { nullsOf } from '../../vis/interpolation';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  fakeEditorSource.data = F;
});

afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
});

type Vis = DataPanelSpec['vis'];

interface Editor {
  readonly t: Board;
  readonly d: HTMLElement;
  /** The vis of p-1 in every spec sent to `saveBoard`, in order. */
  readonly save: () => Vis[];
}

async function editor(vis: Vis, answer = R_A): Promise<Editor> {
  const t = openBoard([{ ...panel('p-1', 'Requests', 'http_requests_total'), vis }]);
  t.range.mockResolvedValue(answer);
  const spy = vi.spyOn(t.api, 'saveBoard');
  await ready('Requests');
  show('Requests');
  if (vis.kind !== 'barchart' && vis.kind !== 'pie' && vis.kind !== 'geomap') {
    await settled(t, 'Requests');
  }
  const d = await editorInEdit(t, 'Requests');
  const save = (): Vis[] =>
    spy.mock.calls.map((c) => c[3].panels[0]?.vis).filter((v): v is Vis => v !== undefined);
  return { t, d, save };
}

async function saveNow({ t, save }: Editor, n: number): Promise<void> {
  await t.user.keyboard('{Control>}s{/Control}');
  await waitFor(() => {
    expect(save()).toHaveLength(n);
  });
}

const visTrigger = (d: HTMLElement): HTMLElement =>
  within(d).getByRole('button', { name: /Visualisation$/ });

async function choose(t: Board, trigger: HTMLElement, option: string): Promise<void> {
  await t.user.click(trigger);
  const found = (await screen.findAllByRole('option')).find((o) => o.textContent === option);
  expect(found, option).toBeDefined();
  if (found !== undefined) await t.user.click(found);
}

describe('editor: the bar chart kind (#173 Part 3b §4.5)', () => {
  it('Bar chart is enabled; choosing it shows its options and no Legend', async () => {
    const e = await editor({ kind: 'line' });
    await e.t.user.click(visTrigger(e.d));
    const bar = (await screen.findAllByRole('option')).find((o) => o.textContent === 'Bar chart');
    expect(bar).toBeDefined();
    expect(bar).not.toHaveAttribute('aria-disabled', 'true');
    if (bar !== undefined) await e.t.user.click(bar);
    await waitFor(() => {
      expect(e.d.querySelector('[data-barchart-options]')).not.toBeNull();
    });
    expect(within(e.d).queryByRole('button', { name: /Legend$/ })).toBeNull();
  });

  it('Reducer Sum is in the draft', async () => {
    const e = await editor({ kind: 'barchart' });
    await waitFor(() => {
      expect(e.d.querySelector('[data-barchart-options]')).not.toBeNull();
    });
    await choose(e.t, within(e.d).getByRole('button', { name: /Reducer$/ }), 'Sum');
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({ kind: 'barchart', options: { reducer: 'sum' } });
  });

  it('stat {orientation: auto} → barchart drops the orientation', async () => {
    const e = await editor({ kind: 'stat', options: { orientation: 'auto' } });
    await choose(e.t, visTrigger(e.d), 'Bar chart');
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({ kind: 'barchart' });
  });

  it('Pie is an enabled kind with its options field (#175)', async () => {
    const e = await editor({ kind: 'pie' });
    expect(e.d.querySelector('[data-pie-options]')).not.toBeNull();
    await e.t.user.click(visTrigger(e.d));
    const pie = (await screen.findAllByRole('option')).find((o) => o.textContent === 'Pie');
    expect(pie).toBeDefined();
    expect(pie).not.toHaveAttribute('aria-disabled', 'true');
  });
});

describe('draft preview (T22 §4.5, owner)', () => {
  it('an auto draft with a reducer previews a row-11 answer as a line', async () => {
    const e = await editor({ kind: 'auto', options: { reducer: 'max' } }, rangeByVersion());
    const p = preview(e.d);
    await waitFor(() => {
      expect(p).toHaveAttribute('data-panel-vis', 'line');
    });
    expect(visTrigger(e.d)).toHaveTextContent('Auto (Line)');
  });

  it('Map is an enabled kind with its defaults: no options fieldset, no Legend (#234 Part 3)', async () => {
    const e = await editor({ kind: 'line' });
    await choose(e.t, visTrigger(e.d), 'Map');
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({ kind: 'geomap' });
    expect(within(e.d).queryByRole('button', { name: /Legend$/ })).toBeNull();
    await e.t.user.click(visTrigger(e.d));
    const map = (await screen.findAllByRole('option')).find((o) => o.textContent === 'Map');
    expect(map).not.toHaveAttribute('aria-disabled', 'true');
  });

  it('a v6 server’s refusal of a map reads as unsupported in the editor; other errors keep their text (#234 Part 1 §4.5)', async () => {
    const e = await editor({ kind: 'geomap' });
    const save = vi.spyOn(e.t.api, 'saveBoard').mockRejectedValue(
      new ApiError('invalid', 'invalid board', {
        fields: [
          { pointer: '/panels/0/title', messageKey: 'board.panel.title.tooLong' },
          { pointer: '/panels/0/vis/kind', messageKey: 'board.vis.kind.invalid' },
        ],
      }),
    );
    await e.t.user.type(within(e.d).getByRole('textbox', { name: 'Title' }), ' map');
    await e.t.user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(visTrigger(e.d)).toHaveAccessibleDescription(
        'This server does not support map panels yet',
      );
    });
    expect(within(e.d).getByRole('textbox', { name: 'Title' })).toHaveAccessibleDescription(
      fieldMessage('board.panel.title.tooLong'),
    );
    expect(e.d.textContent).not.toContain(fieldMessage('board.vis.kind.invalid'));
  });

  it('on any other kind the refused kind keeps its own text', async () => {
    const e = await editor({ kind: 'line' });
    const save = vi.spyOn(e.t.api, 'saveBoard').mockRejectedValue(
      new ApiError('invalid', 'invalid board', {
        fields: [{ pointer: '/panels/0/vis/kind', messageKey: 'board.vis.kind.invalid' }],
      }),
    );
    await e.t.user.type(within(e.d).getByRole('textbox', { name: 'Title' }), ' x');
    await e.t.user.keyboard('{Control>}s{/Control}');
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(visTrigger(e.d)).toHaveAccessibleDescription(fieldMessage('board.vis.kind.invalid'));
    });
  });
});

// #551 §4 (T22-020): Instant is PromQL's. A language switch keeps the saved queryType (the save
// never fails); on LogQL the Instant option is disabled with its hint and the preview notes that the
// panel runs over the range; back on PromQL Instant is enabled again and the note goes.
describe('editor: instant bar chart and the query language (#551)', () => {
  it('switching the language keeps queryType and saves', async () => {
    const e = await editor({ kind: 'barchart' });
    const instant = (): HTMLElement => within(e.d).getByRole('radio', { name: 'Instant' });
    await e.t.user.click(instant());
    await choose(e.t, within(e.d).getByRole('button', { name: /Query language$/ }), 'LogQL');
    await waitFor(() => {
      expect(instant()).toBeDisabled();
    });
    expect(instant()).toBeChecked();
    expect(
      within(e.d).getByText(
        'Instant is for PromQL queries; a LogQL query runs over the time range',
      ),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(preview(e.d).querySelector('[data-instant-note]')).not.toBeNull();
    });
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({ kind: 'barchart', options: { queryType: 'instant' } });
    expect(e.d.querySelector('[data-field-error], [aria-invalid="true"]')).toBeNull();
    await choose(e.t, within(e.d).getByRole('button', { name: /Query language$/ }), 'PromQL');
    await waitFor(() => {
      expect(instant()).toBeEnabled();
    });
    expect(instant()).toBeChecked();
    expect(preview(e.d).querySelector('[data-instant-note]')).toBeNull();
  });

  it('a saved instant LogQL bar chart: the Reducer is editable, queryType kept; PromQL again runs instant', async () => {
    const e = await editor({ kind: 'barchart', options: { queryType: 'instant' } });
    const reducer = (): HTMLElement => within(e.d).getByRole('button', { name: /Reducer$/ });
    const lang = (): HTMLElement => within(e.d).getByRole('button', { name: /Query language$/ });
    expect(reducer()).toBeDisabled();
    await choose(e.t, lang(), 'LogQL');
    await waitFor(() => {
      expect(reducer()).toBeEnabled();
    });
    await choose(e.t, reducer(), 'Sum');
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({
      kind: 'barchart',
      options: { queryType: 'instant', reducer: 'sum' },
    });
    // Back on PromQL the panel runs instant again: its instant answer (cached under the same key)
    // and no range request.
    const ranges = e.t.range.mock.calls.length;
    await choose(e.t, lang(), 'PromQL');
    await waitFor(() => {
      expect(reducer()).toBeDisabled();
    });
    await waitFor(() => {
      expect(preview(e.d)).toHaveAttribute('data-panel-vis', 'barchart');
    });
    expect(e.t.instant).toHaveBeenCalled();
    expect(e.t.range.mock.calls.length).toBe(ranges);
    expect(preview(e.d).querySelector('[data-instant-note]')).toBeNull();
  });
});

// The Style section (plan #411 §4.1, §4.2; T27 §4.4): line panels only, after Unit; Missing data
// shows the query's default and stores every choice; a stored Linear beats the auto log; a right
// axis on a new panel.
describe('editor: the Style section (#411)', () => {
  const previewSpec = (e: Editor): VisSpec | undefined => {
    const p = preview(e.d);
    const f = e.t.engine.frames.findLast((x) => x.disposed === 0 && p.contains(x.canvas));
    return f?.last('setSpec')?.[0] as VisSpec | undefined;
  };
  /** The Style section, once its last groups (Axes, Tooltip) are there too, two frames after. */
  const styleRegion = async (e: Editor): Promise<HTMLElement> => {
    const region = await within(e.d).findByRole('region', { name: 'Style' });
    await within(region).findByRole('button', { name: 'Reset Tooltip' });
    return region;
  };
  const radio = (e: Editor, group: string, name: string): HTMLElement =>
    within(within(e.d).getByRole('radiogroup', { name: group })).getByRole('radio', { name });
  const COUNT_HINT = 'Log line counts draw a missing step as 0';

  async function logEditor(vis: Vis, text: string): Promise<Editor> {
    const p: DataPanelSpec = {
      ...panel('p-1', 'Requests', 'x'),
      query: { lang: 'logql', text },
      vis,
    };
    const t = openBoard([p]);
    const answer = {
      ...seriesResult(),
      planned: { query: text, expanded: text, bytes: text.length, stepMs: 1000 },
      series: [
        {
          key: '0000000000000001',
          labels: { job: 'a' },
          timestamps: Float64Array.of(1767225600000, 1767225601000),
          values: Float64Array.of(3, Number.NaN),
        },
      ],
      countLike: true as const,
    };
    t.api.queryLogs = vi.fn(() => Promise.resolve(answer));
    t.range.mockResolvedValue(R_A);
    const spy = vi.spyOn(t.api, 'saveBoard');
    await ready('Requests');
    show('Requests');
    const d = await editorInEdit(t, 'Requests');
    const save = (): Vis[] =>
      spy.mock.calls.map((c) => c[3].panels[0]?.vis).filter((v): v is Vis => v !== undefined);
    return { t, d, save };
  }

  it('K1: Style follows Unit for line; bars and stat have none', async () => {
    const e = await editor({ kind: 'line' });
    const style = await styleRegion(e);
    // The Unit field appears a frame after the editor (`AfterFirstFrame`, #90): Style can be first.
    const unit = await within(e.d).findByRole('button', { name: /Unit$/ });
    expect(unit.compareDocumentPosition(style) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    for (const kind of ['bars', 'stat'] as const) {
      const x = await editor({ kind });
      await within(x.d).findByRole('button', { name: /Unit$/ });
      expect(within(x.d).queryByRole('region', { name: 'Style' })).toBeNull();
      cleanup();
    }
  });

  it('K2a: a count shows Zero with the hint; Gaps is stored and survives a change to PromQL', async () => {
    const text = 'sum(count_over_time({job="a"}[1m]))';
    const e = await logEditor({ kind: 'line' }, text);
    await styleRegion(e);
    await waitFor(() => {
      expect(radio(e, 'Missing values', 'Zero')).toBeChecked();
    });
    expect(within(e.d).getByText(COUNT_HINT)).toBeInTheDocument();
    await e.t.user.click(radio(e, 'Missing values', 'Gaps'));
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({ kind: 'line', options: { nulls: 'gap' } });
    cleanup();
    const p = await editor({ kind: 'line', options: { nulls: 'gap' } });
    await styleRegion(p);
    expect(radio(p, 'Missing values', 'Gaps')).toBeChecked();
    await waitFor(() => {
      const s = previewSpec(p);
      expect(s?.kind === 'line' && s.style ? nullsOf(s.style) : null).toEqual({ mode: 'gap' });
    });
  });

  it('K2b: Zero on PromQL stays stored on a count; Reset returns to the count default', async () => {
    const e = await editor({ kind: 'line' });
    await styleRegion(e);
    await e.t.user.click(radio(e, 'Missing values', 'Zero'));
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({ kind: 'line', options: { nulls: 'zero' } });
    cleanup();
    const text = 'sum(count_over_time({job="a"}[1m]))';
    const c = await logEditor({ kind: 'line', options: { nulls: 'zero' } }, text);
    await styleRegion(c);
    await waitFor(() => {
      expect(radio(c, 'Missing values', 'Zero')).toBeChecked();
    });
    expect(within(c.d).queryByText(COUNT_HINT)).toBeNull();
    await c.t.user.click(within(c.d).getByRole('button', { name: 'Reset Missing data' }));
    await saveNow(c, 1);
    expect(c.save()[0]).toEqual({ kind: 'line' });
    expect(radio(c, 'Missing values', 'Zero')).toBeChecked();
    expect(within(c.d).getByText(COUNT_HINT)).toBeInTheDocument();
  });

  it('K3: Linear beats the auto log and stays after a reload', async () => {
    const wide = {
      ...R_A,
      series: R_A.series.map((s) => ({ ...s, values: Float64Array.of(1, 100_000, 50) })),
    };
    const e = await editor({ kind: 'line' }, wide);
    await styleRegion(e);
    const leftScale = (x: Editor): unknown => {
      const s = previewSpec(x);
      return s?.kind === 'line' ? s.axes?.find((a) => a.side === 'left')?.scale : undefined;
    };
    await waitFor(() => {
      expect(leftScale(e)).toEqual({ kind: 'log', base: 10 });
    });
    const scale = within(e.d).getByRole('button', { name: /Scale$/ });
    expect(scale).toHaveTextContent('Auto (Log 10)');
    await choose(e.t, scale, 'Linear');
    await waitFor(() => {
      expect(leftScale(e)).toEqual({ kind: 'linear' });
    });
    await saveNow(e, 1);
    const saved = e.save()[0];
    expect(saved?.axes).toEqual({ left: { scale: { kind: 'linear' } } });
    cleanup();
    if (saved === undefined) return;
    const again = await editor(saved, wide);
    await styleRegion(again);
    await waitFor(() => {
      expect(leftScale(again)).toEqual({ kind: 'linear' });
    });
    expect(within(again.d).getByRole('button', { name: /Scale$/ })).toHaveTextContent('Linear');
  });

  it('K4: a right axis on a new panel', async () => {
    const e = await editor({ kind: 'line' });
    const style = await styleRegion(e);
    await e.t.user.click(within(e.d).getByRole('button', { name: 'Add right axis' }));
    await e.t.user.type(within(e.d).getByRole('textbox', { name: 'Axis label' }), 'ms');
    await e.t.user.type(within(style).getByRole('textbox', { name: 'Decimals' }), '2');
    await saveNow(e, 1);
    const saved = e.save()[0];
    expect(saved?.axes).toEqual({ right: { label: 'ms', decimals: 2 } });
    cleanup();
    if (saved === undefined) return;
    const again = await editor(saved);
    const styleAgain = await styleRegion(again);
    await again.t.user.click(radio(again, 'Axis', 'Right'));
    expect(within(again.d).getByRole('textbox', { name: 'Axis label' })).toHaveValue('ms');
    expect(within(styleAgain).getByRole('textbox', { name: 'Decimals' })).toHaveValue('2');
  });
});

describe('editor: a change of kind and the overrides (#565, T28 §4.7)', () => {
  const overrides = [
    { match: { by: 'name' as const, name: 'a' }, set: { style: { drawStyle: 'bars' as const } } },
    {
      match: { by: 'name' as const, name: 'b' },
      set: { decimals: 1, axisPlacement: 'right' as const },
    },
  ];
  const note = (d: HTMLElement): string | null =>
    d.querySelector('[data-held-fields]')?.textContent || null;

  it('a change of kind holds overrides', async () => {
    const e = await editor({ kind: 'line', fields: { overrides } });
    const { t, d } = e;
    expect(note(d)).toBeNull();
    // The status is there before its text, so a screen reader reads that (code review B1, 12).
    const status = d.querySelector('[data-held-fields]');
    expect(status).toHaveAttribute('role', 'status');
    await choose(t, visTrigger(d), 'Stat');
    await waitFor(() => {
      expect(note(d)).toBe(
        'Not used by this chart: Axis, Style (2 overrides). Kept until you save the board.',
      );
    });
    expect(d.querySelector('[data-held-fields]')).toBe(status);
    await choose(t, visTrigger(d), 'Heatmap');
    await waitFor(() => {
      expect(note(d)).toBe(
        'Not used by this chart: Decimals, Axis, Style (2 overrides). Kept until you save the board.',
      );
    });
    // Back on a line everything is there again, and saved.
    await choose(t, visTrigger(d), 'Line');
    await waitFor(() => {
      expect(note(d)).toBeNull();
    });
    await t.user.type(within(d).getByRole('textbox', { name: 'Title' }), 'x');
    await saveNow(e, 1);
    expect(e.save()[0]?.fields).toEqual({ overrides });
  });

  it('a save keeps only what the kind takes and lets the rest go', async () => {
    const e = await editor({ kind: 'line', fields: { overrides } });
    await choose(e.t, visTrigger(e.d), 'Stat');
    await waitFor(() => {
      expect(note(e.d)).not.toBeNull();
    });
    await saveNow(e, 1);
    expect(e.save()[0]).toEqual({
      kind: 'stat',
      fields: { overrides: [{ match: { by: 'name', name: 'b' }, set: { decimals: 1 } }] },
    });
    await waitFor(() => {
      expect(note(document.body)).toBeNull();
    });
  });
});
