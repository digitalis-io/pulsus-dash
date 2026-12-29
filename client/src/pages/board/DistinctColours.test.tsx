/**
 * unit:distinct-colours on a board (#888; T02-005, ADR-0095): a refresh that brings the same series sends no spec, and
 * neither the legend's sort nor a series on its own changes a colour.
 */
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { VisSpec } from '../../engine/api';
import { seriesColourOf } from '../../engine/canvas2d/seriesColour';
import accentStyles from '../../inspector/accent.module.css';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { frameOf, openBoard, ready, settled, show } from '../../test/boardPanelKit';
import { panel, panelOf } from '../../test/boardTestKit';
import { range, ser } from '../../test/exploreTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
});
afterEach(() => {
  cleanup();
  uninstallIntersectionObserver();
});

/** Two whose keys ask for one colour, and one of the next. */
const SERIES = [
  ser(0x11, { svc: 'a' }, [1, 3, 1]),
  ser(0x21, { svc: 'b' }, [2, 2, 2]),
  ser(0x32, { svc: 'c' }, [5, 4, 3]),
];

describe('unit:distinct-colours, a board panel', () => {
  it('a refresh with the same series sends their data and no spec; the legend changes no colour', async () => {
    const vis = { kind: 'line', legendFormat: '{{svc}}', legend: { mode: 'table' } } as const;
    const t = openBoard([{ ...panel('p-1', 'Load', 'up'), vis }]);
    t.range.mockResolvedValue(range(SERIES));
    await ready('Load');
    show('Load');
    await settled(t, 'Load');
    const sent = (what: 'setSpec' | 'setData') =>
      (frameOf(t, 'Load')?.calls ?? []).filter((c) => c.method === what).map((c) => c.args);
    const drawnIn = (): number[] => {
      const spec = sent('setSpec').at(-1)?.[0] as VisSpec;
      return SERIES.map((s) => seriesColourOf(spec, s));
    };
    expect(drawnIn()).toEqual([1, 3, 2]);
    const specs = sent('setSpec').length;
    const data = sent('setData').length;
    // Other values, in another order.
    t.range.mockResolvedValue(
      range([...SERIES].reverse().map((s) => ({ ...s, values: s.values.map((v) => 9 - v) }))),
    );
    await t.user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(sent('setData').length).toBeGreaterThan(data);
    });
    expect(sent('setSpec')).toHaveLength(specs);
    await t.user.click(within(panelOf('Load')).getByRole('button', { name: /^Last/ }));
    expect(sent('setSpec')).toHaveLength(specs);
    await t.user.click(within(panelOf('Load')).getByRole('button', { name: /^b\b/ }));
    await waitFor(() => {
      expect((sent('setData').at(-1)?.[0] as { series: unknown[] }).series).toHaveLength(1);
    });
    expect(drawnIn()).toEqual([1, 3, 2]);
  });

  it('the Inspector has the colour that its series is drawn in', async () => {
    const vis = { kind: 'line', legendFormat: '{{svc}}' } as const;
    const t = openBoard([{ ...panel('p-1', 'Load', 'up'), vis }]);
    t.range.mockResolvedValue(range(SERIES));
    await ready('Load');
    show('Load');
    await settled(t, 'Load');
    const [, b] = SERIES;
    if (b === undefined) throw new Error('no series');
    act(() => {
      frameOf(t, 'Load')?.emit('select', {
        source: 'pointer',
        item: { kind: 'point', key: b.key, tMs: b.timestamps[0] ?? 0, value: 2 },
      });
    });
    const layer = await waitFor(() => {
      const el = document.querySelector('[data-inspector] [data-accent="series"]');
      expect(el).not.toBeNull();
      return el as Element;
    });
    // Its key asks for the second colour, which another has.
    expect(layer.classList).toContain(accentStyles['s4']);
    expect(layer.classList).not.toContain(accentStyles['s2']);
  });
});
