/**
 * unit:held-fields (#565 part B; T28 §4.7, VIZ-140): what a change of kind sets aside of the field
 * overrides, and what comes back: into the override it was cut from where that has no newer value, else
 * at its old place, so the winner of each property is as before; the board page's rules for it.
 */
import { describe, expect, it } from 'vitest';
import type { Board, BoardSpec, DataPanelSpec, FieldOverride, FieldProps } from '../api/types';
import { panel } from '../test/boardTestKit';
import { allPanels } from './allPanels';
import { boardReducer, initialState, type BoardPageState } from './editorState';
import { FIELD_PROPS } from './fieldsEditor';
import {
  changeKind,
  heldProps,
  joinFields,
  moveHeld,
  putHeld,
  takeHeld,
  type HeldFields,
} from './heldFields';
import { checkBoardSpec } from './spec';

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
        { at: 0, kept: false, override: ALL[0] },
        { at: 0, kept: true, override: over('b', { style: { lineWidth: 3 } }) },
      ],
    });
    expect(changeKind(stat.vis, stat.held, 'line')).toEqual({ vis: LINE, held: null });
    // Through a kind that takes none.
    const map = changeKind(stat.vis, stat.held, 'heatmap');
    expect(map.vis).toEqual({ kind: 'heatmap' });
    expect(changeKind(map.vis, map.held, 'line')).toEqual({ vis: LINE, held: null });
    expect(changeKind({ kind: 'line' }, null, 'heatmap').held).toBeNull();
  });

  it('thresholds: a field’s own go with their kinds, and percent waits for one with limits (T28-003)', () => {
    const steps = (value: number, mode?: 'percent') => ({
      direction: 'above' as const,
      ...(mode === undefined ? {} : { mode }),
      steps: [{ value, state: 'failing' as const, label: '' }],
    });
    const gauge: Vis = {
      kind: 'gauge',
      thresholds: steps(80, 'percent'),
      fields: {
        overrides: [
          over('a', { thresholds: steps(10) }),
          over('b', { decimals: 1, thresholds: steps(50, 'percent') }),
        ],
      },
    };
    for (const kind of ['line', 'table', 'barchart', 'heatmap'] as const) {
      const to = changeKind(gauge, null, kind);
      expect(to.vis).not.toHaveProperty('thresholds');
      expect(to.held?.thresholds, kind).toEqual(gauge.thresholds);
      const spec = boardOf([{ ...panel('p-1', 'A', 'up'), vis: to.vis }]).spec;
      expect(checkBoardSpec(spec), kind).toEqual([]);
      expect(heldProps(to.held as HeldFields, FIELD_PROPS)).toContain('thresholds');
      expect(changeKind(to.vis, to.held, 'gauge'), kind).toEqual({ vis: gauge, held: null });
    }
    // A table keeps a column's own in values.
    expect(changeKind(gauge, null, 'table').vis.fields?.overrides).toEqual([
      over('a', { thresholds: steps(10) }),
      over('b', { decimals: 1 }),
    ]);
    // Values stay on a line, and others that the panel got meanwhile go before those that wait.
    const line = changeKind(gauge, null, 'line');
    const newer = changeKind({ ...line.vis, thresholds: steps(7) }, line.held, 'gauge');
    expect(newer.vis.thresholds).toEqual(steps(7));
    expect(newer.held).toBeNull();
    // Percents come back with the limits that they are of, unless the panel has others since.
    const full: Vis = { ...gauge, options: { min: 0, max: 500 } };
    for (const kind of ['line', 'table', 'barchart'] as const) {
      const to = changeKind(full, null, kind);
      expect(to.held?.limits, kind).toEqual({ min: 0, max: 500 });
      expect(changeKind(to.vis, to.held, 'gauge').vis.options, kind).toEqual({ min: 0, max: 500 });
      const twice = changeKind(to.vis, to.held, 'line');
      expect(changeKind(twice.vis, twice.held, 'gauge').vis, kind).toEqual(full);
    }
    // Those of an override are of the panel's limits too.
    const theirs: Vis = {
      kind: 'gauge',
      options: { min: 0, max: 500 },
      fields: { overrides: [over('a', { decimals: 1, thresholds: steps(80, 'percent') })] },
    };
    for (const kind of ['table', 'line', 'heatmap'] as const) {
      const to = changeKind(theirs, null, kind);
      expect(to.held?.limits, kind).toEqual({ min: 0, max: 500 });
      const twice = changeKind(to.vis, to.held, 'line');
      expect(changeKind(twice.vis, twice.held, 'gauge'), kind).toEqual({ vis: theirs, held: null });
    }
    // Of an override that is removed meanwhile nothing waits.
    const table = changeKind(theirs, null, 'table');
    const gone = takeHeld(table.held, 0, 1).held;
    expect(changeKind({ kind: 'table' }, gone, 'gauge').vis.options).toBeUndefined();
    // What is held stays while the overrides are edited.
    const only = changeKind({ kind: 'gauge', thresholds: steps(80, 'percent') }, null, 'line');
    expect(only.held).toEqual({ overrides: [], thresholds: steps(80, 'percent') });
    expect(takeHeld(only.held, 0, 1).held).toBe(only.held);
    expect(moveHeld(only.held, [1], [])).toBe(only.held);
  });

  it('a table takes names, units, decimals and no-value texts; its dates are its own (v36)', () => {
    const line: Vis = {
      kind: 'line',
      fields: {
        defaults: { decimals: 1, max: 5, noValue: '-' },
        overrides: [
          over('a', { displayName: 'A', min: 0 }),
          over('b', { style: { lineWidth: 3 } }),
        ],
      },
    };
    const table = changeKind(line, null, 'table');
    expect(table.vis.fields).toEqual({
      defaults: { decimals: 1, noValue: '-' },
      overrides: [over('a', { displayName: 'A' })],
    });
    expect(changeKind(table.vis, table.held, 'line')).toEqual({ vis: line, held: null });
    const dated: Vis = {
      kind: 'table',
      fields: { overrides: [over('a', { displayName: 'A', unit: { id: 'dateTime' } })] },
    };
    const back = changeKind(dated, null, 'line');
    expect(back.vis.fields?.overrides).toEqual([over('a', { displayName: 'A' })]);
    expect(changeKind(back.vis, back.held, 'table')).toEqual({ vis: dated, held: null });
  });

  it('a gauge as a bar chart and back is the gauge it was (#565 part C)', () => {
    const gauge: Vis = {
      kind: 'gauge',
      fields: {
        defaults: { decimals: 1 },
        overrides: [
          over('a', { unit: { id: 'bytes' }, max: 10, displayName: 'A' }),
          over('b', { min: 1 }),
        ],
      },
    };
    const bars = changeKind(gauge, null, 'barchart');
    expect(bars.vis.fields).toEqual({
      defaults: { decimals: 1 },
      overrides: [over('a', { displayName: 'A' })],
    });
    expect(heldProps(bars.held ?? { overrides: [] }, FIELD_PROPS)).toEqual(['unit', 'min', 'max']);
    expect(changeKind(bars.vis, bars.held, 'gauge')).toEqual({ vis: gauge, held: null });
  });

  it('a newer value wins, whatever the matcher is by now', () => {
    const { held } = changeKind(LINE, null, 'stat');
    const now = [
      { match: { by: 'name' as const, name: 'renamed' }, set: { decimals: 5 } },
      over('c', { decimals: 2 }),
    ];
    expect(joinFields({ overrides: now }, held)?.overrides).toEqual([
      ALL[0],
      {
        match: { by: 'name', name: 'renamed' },
        set: { decimals: 5, style: { lineWidth: 3 } },
      },
      ALL[2],
    ]);
  });

  it('two overrides of one matcher keep their order and their number (code review B1, 3)', () => {
    const list: FieldOverride[] = [
      over('rx0', { unit: { id: 'bytes' } }),
      { match: { by: 'regex', pattern: '^rx.*' }, set: { style: { lineWidth: 5 } } },
      over('rx0', { style: { lineWidth: 1 } }),
    ];
    const line: Vis = { kind: 'line', fields: { overrides: list } };
    const stat = changeKind(line, null, 'stat');
    expect(changeKind(stat.vis, stat.held, 'line')).toEqual({ vis: line, held: null });
  });

  /** A small deterministic source of numbers in [0, n). */
  const numbers = (seed: number) => {
    let x = seed;
    return (n: number): number => {
      x = (Math.imul(x, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (x >>> 8) % n;
    };
  };
  const PARTS: readonly FieldProps[] = [
    { decimals: 1 },
    { unit: { id: 'bytes' } },
    { axisPlacement: 'right' },
    { style: { lineWidth: 2 } },
  ];
  const randomList = (r: (n: number) => number): FieldOverride[] =>
    Array.from({ length: 1 + r(6) }, () => {
      const set = Object.assign({}, ...PARTS.filter(() => r(2) === 1)) as FieldProps;
      // Three matchers, so most lists have some of the same.
      return over(`s${String(r(3))}`, Object.keys(set).length === 0 ? { decimals: r(9) } : set);
    });

  it('any list comes back as it was, over any kinds', () => {
    const r = numbers(565);
    for (let n = 0; n < 500; n++) {
      const vis: Vis = { kind: 'line', fields: { overrides: randomList(r) } };
      let at: ReturnType<typeof changeKind> = { vis, held: null };
      for (let k = 0; k <= r(3); k++) {
        at = changeKind(at.vis, at.held, r(3) === 0 ? 'heatmap' : 'stat');
      }
      expect(changeKind(at.vis, at.held, 'line')).toEqual({ vis, held: null });
    }
  });

  it('any list with one removed on the stat comes back without that one alone', () => {
    const r = numbers(77);
    for (let n = 0; n < 500; n++) {
      const list = randomList(r);
      const stat = changeKind({ kind: 'line', fields: { overrides: list } }, null, 'stat');
      const stayed = stat.vis.fields?.overrides ?? [];
      if (stayed.length === 0) continue;
      const ids = stayed.map((_, i) => 100 + i);
      const i = r(stayed.length);
      const { held } = takeHeld(stat.held, i, 100 + i);
      const rest = moveHeld(
        held,
        ids,
        ids.filter((id) => id !== 100 + i),
      );
      const fields = joinFields({ overrides: stayed.filter((_, k) => k !== i) }, rest);
      // The place in the whole list of the i-th one that a stat keeps.
      const whole = list.flatMap((o, k) => ('decimals' in o.set || 'unit' in o.set ? [k] : []))[i];
      expect(fields?.overrides ?? []).toEqual(list.filter((_, k) => k !== whole));
    }
  });

  it('a part follows its card: moved, emptied for a moment, removed and put back', () => {
    const { held } = changeKind(LINE, null, 'stat');
    // The stat has b (card 1) and c (card 2); b's style and the whole of a are held.
    const b = held?.overrides[1];
    const down = moveHeld(held, [1, 2], [2, 1]);
    expect(down?.overrides).toEqual([
      { at: 0, kept: false, override: ALL[0] },
      { ...b, at: 1 },
    ]);
    const empty = moveHeld(held, [1, 2], [2]);
    expect(empty?.overrides[1]).toEqual({ ...b, kept: false, card: 1 });
    expect(moveHeld(empty, [2], [1, 2])).toEqual(held);
    expect(takeHeld(empty, null, 1).part).toEqual(empty?.overrides[1]);
    expect(moveHeld(held, [1, 2], [1, 2, 3])).toBe(held);
    const gone = takeHeld(held, 0, 1);
    expect(gone.part).toEqual(b);
    expect(gone.held?.overrides).toHaveLength(1);
    expect(gone.part === null ? null : putHeld(gone.held, gone.part, 0)).toEqual(held);
    expect(takeHeld(held, 1, 2)).toEqual({ held, part: null });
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
