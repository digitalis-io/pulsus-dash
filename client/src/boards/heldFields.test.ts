/**
 * unit:held-fields (#565 part B; T28 §4.7, VIZ-140): what a change of kind sets aside of the field
 * overrides, and what comes back: into the override of the same matcher where it has no newer value,
 * else at its old place; the board page's rules for it.
 */
import { describe, expect, it } from 'vitest';
import type { Board, BoardSpec, DataPanelSpec, FieldOverride, FieldProps } from '../api/types';
import { panel } from '../test/boardTestKit';
import { allPanels, boardReducer, initialState, type BoardPageState } from './editorState';
import { changeKind, heldProps, joinFields, putHeld, takeHeld } from './heldFields';

type Vis = DataPanelSpec['vis'];
const over = (name: string, set: FieldProps): FieldOverride => ({
  match: { by: 'name', name },
  set,
});
const boardOf = (panels: BoardSpec['panels'], sections: BoardSpec['sections'] = []): Board => ({
  uid: 'b-9',
  title: 'B',
  version: 1,
  updatedAt: '2026-12-26T12:00:00.000Z',
  updatedBy: 'Ada Admin',
  etag: '1',
  spec: { title: 'B', panels, sections },
});
const ALL: FieldOverride[] = [
  over('a', { axisPlacement: 'right', style: { drawStyle: 'bars' } }),
  over('b', { decimals: 1, style: { lineWidth: 3 } }),
  over('c', { decimals: 2 }),
];
const LINE: Vis = {
  kind: 'line',
  fields: { defaults: { decimals: 0, min: 1 }, overrides: ALL },
};

describe('unit:held-fields', () => {
  it('a line to a stat and back is the same line', () => {
    const stat = changeKind(LINE, null, 'stat');
    expect(stat.vis.fields).toEqual({
      defaults: { decimals: 0 },
      overrides: [over('b', { decimals: 1 }), over('c', { decimals: 2 })],
    });
    expect(stat.held).toEqual({
      defaults: { min: 1 },
      overrides: [
        { at: 0, override: ALL[0] },
        { at: 1, override: over('b', { style: { lineWidth: 3 } }) },
      ],
    });
    expect(changeKind(stat.vis, stat.held, 'line')).toEqual({ vis: LINE, held: null });
    // Through a kind that takes none.
    const map = changeKind(stat.vis, stat.held, 'heatmap');
    expect(map.vis).toEqual({ kind: 'heatmap' });
    expect(changeKind(map.vis, map.held, 'line')).toEqual({ vis: LINE, held: null });
    expect(changeKind({ kind: 'line' }, null, 'heatmap').held).toBeNull();
  });

  it('a newer value wins, and a changed list keeps the rest', () => {
    const { held } = changeKind(LINE, null, 'heatmap');
    const now: Vis = { kind: 'line', fields: { overrides: [over('b', { decimals: 5 })] } };
    expect(joinFields(now.fields, held)?.overrides).toEqual([
      ALL[0],
      over('b', { decimals: 5, style: { lineWidth: 3 } }),
      ALL[2],
    ]);
    // Two overrides of one matcher take theirs in order.
    const twice = [over('a', { style: { stack: 'none' } }), over('a', { style: { lineWidth: 1 } })];
    const both = changeKind({ kind: 'line', fields: { overrides: twice } }, null, 'stat');
    expect(changeKind(both.vis, both.held, 'line').vis.fields?.overrides).toEqual(twice);
  });

  it('a removed override takes its part; it can come back', () => {
    const { held } = changeKind(LINE, null, 'stat');
    const a = takeHeld(held, { by: 'name', name: 'a' });
    expect(a.held?.overrides.map((h) => h.at)).toEqual([1]);
    expect(a.part === null ? null : putHeld(a.held, a.part)).toEqual(held);
    expect(takeHeld(held, { by: 'name', name: 'x' })).toEqual({ held, part: null });
    expect(held === null ? [] : heldProps(held, ['min', 'axisPlacement', 'style', 'unit'])).toEqual(
      ['min', 'axisPlacement', 'style'],
    );
  });

  it('lives beside the draft: dropped with it, with its panel and by a save; copied with a copy', () => {
    const board = boardOf([{ ...panel('p-1', 'P', 'up'), vis: LINE }]);
    const start = initialState(board);
    const to = changeKind(LINE, null, 'stat');
    const s = boardReducer(start, {
      type: 'updatePanel',
      id: 'p-1',
      patch: { vis: to.vis },
      held: to.held,
    });
    const ids = (x: BoardPageState): string[] => Object.keys(x.held);
    expect(ids(s)).toEqual(['p-1']);
    // Another edit, Done and a failed save keep it.
    let kept = boardReducer(s, { type: 'updatePanel', id: 'p-1', patch: { title: 'Q' } });
    kept = boardReducer(kept, { type: 'select', id: null });
    kept = boardReducer(boardReducer(kept, { type: 'saveStart' }), { type: 'saveFailed' });
    expect(kept.held).toBe(s.held);
    expect(ids(boardReducer(s, { type: 'saveOk', board }))).toEqual([]);
    expect(ids(boardReducer(s, { type: 'loaded', board }))).toEqual([]);
    expect(ids(boardReducer(s, { type: 'removePanel', id: 'p-1' }))).toEqual([]);
    const copy = boardReducer(s, { type: 'duplicatePanel', id: 'p-1' });
    expect(ids(copy)).toHaveLength(2);
    expect(
      allPanels(copy.draft)
        .map((x) => x.panel.id)
        .sort(),
    ).toEqual(ids(copy).sort());
  });

  it('goes with a removed section', () => {
    const base = boardOf(
      [],
      [
        {
          id: 's-1',
          title: '',
          collapsed: false,
          panels: [{ ...panel('p-1', 'P', 'up'), vis: LINE }],
        },
      ],
    );
    const to = changeKind(LINE, null, 'stat');
    const s = boardReducer(initialState(base), {
      type: 'updatePanel',
      id: 'p-1',
      patch: { vis: to.vis },
      held: to.held,
    });
    expect(Object.keys(boardReducer(s, { type: 'removeSection', id: 's-1' }).held)).toEqual([]);
  });
});
