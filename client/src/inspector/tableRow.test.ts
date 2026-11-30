// unit:table-row-inspect (#414; T25-002, T22-026): the `tableRow` target, its selection and model.
import { describe, expect, it } from 'vitest';
import { selectionOf } from '../charts/inspectTarget';
import { joinRefs, pair } from '../dev/tableSynth';
import { P_ORIGIN, pEnv, pRequest } from '../test/inspectorKit';
import { DEFAULT_TABLE_OPTIONS, tableModel } from '../vis/table/model';
import { tableRowTarget } from '../vis/table/rowTarget';
import type { Thresholds } from '../vis/thresholds';
import { inspectorModel } from './model';
import { pivotInstant, pivotWindow } from './pivots';
import type { InspectorTarget } from './types';

const TH: Thresholds = { direction: 'above', steps: [{ value: 15, state: 'failing', label: '' }] };
const CTX = { unit: { kind: 'none' } as const, legendFormat: null };

describe('unit:table-row-inspect', () => {
  it('a joined row: its fields, values, states and join labels; it selects its members', () => {
    const m = tableModel(
      joinRefs(),
      null,
      { ...DEFAULT_TABLE_OPTIONS, joinBy: ['instance'] },
      { ...CTX, thresholds: TH },
    );
    const target: InspectorTarget = {
      type: 'tableRow',
      target: tableRowTarget(m, 1, {
        panelId: 'p-1',
        title: 'Hosts',
        stepMs: null,
        timeZone: 'UTC',
      }),
    };
    expect(target.target.key).toBe(m.keys[1]);
    expect(target.target.labels).toEqual({ instance: 'i-2' });
    expect(target.target.fields.map((f) => [f.header, f.text, f.state])).toEqual([
      ['instance', 'i-2', null],
      ['Value #A', '20', 'failing'],
      ['Value #B', '0.25', 'ok'],
    ]);
    expect(selectionOf(target)).toEqual({ keys: m.members[1], fromMs: null, toMs: null });
    const im = inspectorModel(
      pRequest({ origin: { ...P_ORIGIN, title: 'Hosts' }, target }),
      pEnv(),
    );
    expect(im.heading).toBe('Hosts');
    expect(im.primary).toBe('20');
    expect(im.primaryState).toBe('failing');
    expect(im.facts.map((f) => `${f.label} ${f.value}`)).toEqual([
      'Value #A 20',
      'Value #B 0.25',
      'State Failing',
    ]);
    expect(im.labels).toEqual([['instance', 'i-2']]);
    expect(im.announce).toBe('Inspector: Hosts, 20');
    expect(pivotInstant(target)).toBeNull();
  });

  it('a time row selects its interval [t, t + step) with no keys', () => {
    const m = tableModel(
      [{ ref: 'A', legendFormat: null, result: pair() }],
      null,
      { ...DEFAULT_TABLE_OPTIONS, rows: 'time' },
      { ...CTX, thresholds: null },
    );
    const target: InspectorTarget = {
      type: 'tableRow',
      target: tableRowTarget(m, 2, {
        panelId: 'p-1',
        title: 'Up',
        stepMs: 60_000,
        timeZone: 'UTC',
      }),
    };
    expect(target.target.interval).toEqual({ fromMs: 120_000, toMs: 180_000 });
    expect(selectionOf(target)).toEqual({ keys: [], fromMs: 120_000, toMs: 180_000 });
    expect(target.target.fields[0]).toMatchObject({ header: 'Time', text: '1970-01-01 00:02:00' });
    expect(pivotInstant(target)).toBe(120_000);
    expect(pivotWindow(target, { fromMs: 0, toMs: 1 })).toEqual({ fromMs: 60_000, toMs: 180_000 });
  });
});
