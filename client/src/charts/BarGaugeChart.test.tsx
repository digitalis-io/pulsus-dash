/**
 * `<BarGaugeChart>` (#415; T22-023, T22-028 to T22-030, VIZ-101, VIZ-102): the fit mounts one
 * `bargauge` frame with every row (virtualised by the engine); the issue chip counts the pre-cap
 * rows, focuses the first failing row (`setFocusMark` and the mirror listbox) and `Show issues
 * only` keeps the non-OK rows; the table view has `name, value, min, max, state, drawn`.
 */
import { act, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BargaugeSpec, FrameData } from '../engine/api';
import { DISK_THRESHOLDS, diskHosts } from '../dev/gaugeSynth';
import { fkey } from '../test/categoryFixtures';
import { lastFrame, renderChart } from '../test/chartFrameKit';
import { fakeEngine } from '../test/fakeEngine';
import { installResizeObserver, resizeOf } from '../test/fakeResizeObserver';
import type { ExploreResult } from '../vis/autovis';
import { bargaugeModel, type BargaugeModel } from '../vis/bargauge';
import { BarGaugeChart } from './BarGaugeChart';

type Result = Exclude<ExploreResult, { kind: 'string' }>;

beforeEach(() => {
  installResizeObserver();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      ({
        font: '',
        measureText: (t: string) => ({ width: 6 * Array.from(t).length }),
      }) as unknown as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** 300 hosts with 3 failing (VIZ-102's acceptance: hosts 40, 120 and 260). */
function hosts(): BargaugeModel {
  return bargaugeModel(diskHosts(300, { 40: 95, 120: 91, 260: 97 }) as Result, {
    title: 'Disk',
    unit: { kind: 'percent' },
    options: { mode: 'lcd' },
    thresholds: DISK_THRESHOLDS,
  });
}

function Harness({ model }: { model: BargaugeModel }) {
  const [table, setTable] = useState(false);
  return (
    <BarGaugeChart model={model} title="Disk" onNarrow={vi.fn()} table={table} onTable={setTable} />
  );
}

function mount(m: BargaugeModel) {
  const engine = fakeEngine();
  renderChart(engine, <Harness model={m} />);
  const cell = document.querySelector('[data-bargauge-cell]');
  if (cell === null) throw new Error('no cell');
  act(() => {
    resizeOf(cell, 600, 300);
  });
  return engine;
}

const lastSpec = (engine: ReturnType<typeof fakeEngine>): BargaugeSpec =>
  lastFrame(engine).last('setSpec')?.[0] as BargaugeSpec;
const lastData = (engine: ReturnType<typeof fakeEngine>) =>
  lastFrame(engine).last('setData')?.[0] as Extract<FrameData, { kind: 'categories' }>;

describe('unit:bargauge-chart (BarGaugeChart)', () => {
  it('one bargauge frame with every row on the shared 0–100 % scale', () => {
    const engine = mount(hosts());
    expect(document.querySelectorAll('[data-chart-frame]')).toHaveLength(1);
    expect(lastSpec(engine)).toMatchObject({
      kind: 'bargauge',
      mode: 'lcd',
      track: true,
      scale: { min: 0, max: 100 },
    });
    expect(lastData(engine).categories).toHaveLength(300);
    // The mirror listbox: one option per row.
    expect(
      screen.getByRole('listbox', { name: /Disk/ }).querySelectorAll('[role=option]'),
    ).toHaveLength(300);
  });

  it('the issue chip: ■ 3 failing, which focuses the first failing row', async () => {
    const engine = mount(hosts());
    const chip = screen.getByRole('button', { name: /3 failing\. Go to the first failing/ });
    expect(chip).toHaveTextContent('■ 3 failing');
    await userEvent.click(chip);
    // Rows sort by value descending: host-0260 (97 %) is the first failing row.
    expect(lastFrame(engine).last('setFocusMark')).toEqual([fkey(260)]);
    expect(document.activeElement?.getAttribute('role')).toBe('listbox');
  });

  it('Show issues only keeps the 3 failing rows, and back', async () => {
    const engine = mount(hosts());
    const only = screen.getByRole('button', { name: 'Show issues only' });
    await userEvent.click(only);
    expect(only).toHaveAttribute('aria-pressed', 'true');
    expect(lastData(engine).categories.map((r) => r.labels['host'])).toEqual([
      'host-0260',
      'host-0040',
      'host-0120',
    ]);
    await userEvent.click(only);
    expect(lastData(engine).categories).toHaveLength(300);
  });

  it('no thresholds: no chip', () => {
    mount(
      bargaugeModel(diskHosts(5) as Result, {
        title: 'Disk',
        unit: { kind: 'percent' },
        options: undefined,
        thresholds: null,
      }),
    );
    expect(document.querySelectorAll('[data-chart-frame]')).toHaveLength(1);
    expect(document.querySelector('[data-issue-chip]')).toBeNull();
  });

  it('Shift+T: the table view with name, value, min, max, state, drawn', () => {
    mount(hosts());
    const list = screen.getByRole('listbox', { name: /Disk/ });
    fireEvent.keyDown(list, { key: 'T', shiftKey: true });
    const grid = screen.getByRole('grid');
    const heads = [...grid.querySelectorAll('[role=columnheader]')].map((h) => h.textContent);
    expect(heads).toEqual(['name', 'value', 'min', 'max', 'state', 'drawn']);
  });
});
