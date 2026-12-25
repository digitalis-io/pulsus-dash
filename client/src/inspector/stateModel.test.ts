/**
 * unit:inspector-model (T21-009, T25 §5): a state timeline segment as the Inspector shows it: the
 * part "At <time>", what is drawn "Shown as", the reduction suffix and the member lists.
 */
import { describe, expect, it } from 'vitest';
import type { SeriesFrame } from '../data/frames';
import type { ValueMapping } from '../engine/api';
import { selectionOf } from '../charts/inspectTarget';
import { stateTarget } from '../charts/stateTarget';
import { pEnv, pRequest } from '../test/inspectorKit';
import { hitTest, markAt, reduceRow, segmentOf, stateRuns } from '../vis/transforms/stateRuns';
import { inspectorModel } from './model';

const K = '00000000000000a1';
/** Times are offsets from B (the pivots need a window after the epoch). */
const B = Date.UTC(2026, 10, 29, 12, 0);
const fact = (m: ReturnType<typeof inspectorModel>, label: string): string | undefined =>
  m.facts.find((f) => f.label === label)?.value;

function target(
  ts: number[],
  vs: number[],
  m: readonly ValueMapping[],
  w: { fromMs: number; toMs: number },
  px: number,
  atMs: number,
) {
  const s: SeriesFrame = {
    key: K,
    labels: { job: 'api' },
    timestamps: Float64Array.from(ts, (x) => x + B),
    values: Float64Array.from(vs),
  };
  const bw = { fromMs: w.fromMs + B, toMs: w.toMs + B };
  const marks = reduceRow('P1', stateRuns('P1', [s], m, 1000, bw), bw, px);
  const h = hitTest(marks, atMs + B);
  if (h === null) expect.fail('no hit');
  const mark = marks[markAt(marks, atMs + B)];
  if (mark === undefined) expect.fail('no mark');
  const item = segmentOf(K, atMs + B, h, mark);
  return stateTarget([s], item, 'P1', null);
}

describe('unit:inspector-model (state timeline)', () => {
  it('F2: a click at 1 500 inspects the part and its run', () => {
    const m: ValueMapping[] = [
      {
        match: { kind: 'value', value: 1 },
        text: 'down',
        colour: { role: 'state', state: 'failing' },
      },
      {
        match: { kind: 'value', value: 2 },
        text: 'down',
        colour: { role: 'state', state: 'failing' },
      },
    ];
    const t = target([0, 1000, 2000], [1, 2, 1], m, { fromMs: 0, toMs: 3000 }, 300, 1500);
    if (t.type !== 'stateRun') expect.fail('not a state run');
    expect(t.target.atMs).toBe(B + 1500);
    expect(t.target.selected).toMatchObject({
      fromMs: B + 1000,
      toMs: B + 2000,
      value: 2,
      mapping: 1,
      text: 'down',
      state: 'failing',
    });
    expect(t.target.displayed).toMatchObject({
      fromMs: B,
      toMs: B + 3000,
      text: 'down',
      state: 'failing',
      mixed: true,
      distinct: [1, 2],
      samples: 3,
    });
    expect(selectionOf(t)).toEqual({ keys: [K], fromMs: B, toMs: B + 3000 });
    const model = inspectorModel(pRequest({ target: t }), pEnv());
    expect(model.primary).toBe('down');
    expect(model.primaryState).toBe('failing');
    expect(fact(model, 'Shown as')).toBe('down');
    expect(model.labels).toEqual([['job', 'api']]);
  });

  it('F9b: inside a reduction, "Shown as" names the reduction and its members', () => {
    const m: ValueMapping[] = [
      { match: { kind: 'value', value: 0 }, text: 'ok', colour: { role: 'state', state: 'ok' } },
      { match: { kind: 'value', value: 2 }, text: 'v2', colour: { role: 'series', index: 1 } },
      {
        match: { kind: 'value', value: 9 },
        text: 'failing',
        colour: { role: 'state', state: 'failing' },
      },
    ];
    const t = target([0, 30, 80, 100], [0, 2, 9, 0], m, { fromMs: 0, toMs: 1000 }, 10, 50);
    if (t.type !== 'stateRun') expect.fail('not a state run');
    expect(t.target.reason).toBe('reduced');
    expect(selectionOf(t)).toEqual({ keys: [K], fromMs: B + 30, toMs: B + 80 });
    const model = inspectorModel(pRequest({ target: t }), pEnv());
    expect(model.primary).toBe('v2');
    expect(fact(model, 'Shown as')).toBe('3 states (reduced: 3 parts)');
    expect(model.members?.runs?.shown.map((r) => r.text)).toEqual(['ok', 'v2', 'failing']);
    expect(model.members?.runs?.count).toBe(3);
  });

  it('F10: a member of "other (n)" reads "(in other)"', () => {
    const idx = [2, 5, 0, 2, 5, 1, 3, 4, 6];
    const m: ValueMapping[] = idx.map((index, i) => ({
      match: { kind: 'value', value: i + 1 },
      text: `v${String(i + 1)}`,
      colour: { role: 'series', index },
    }));
    const t = target(
      [0, 1000, 2000, 3000, 4000],
      [7, 8, 9, 8, 1],
      m,
      { fromMs: 0, toMs: 5000 },
      500,
      2500,
    );
    if (t.type !== 'stateRun') expect.fail('not a state run');
    const model = inspectorModel(pRequest({ target: t }), pEnv());
    expect(model.primary).toBe('v9 (in other)');
    expect(fact(model, 'Shown as')).toBe('other (2)');
  });
});
