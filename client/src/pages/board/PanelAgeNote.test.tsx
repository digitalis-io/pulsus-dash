/** #865: a panel that shows a last value as the current one says how old it is, on ranges that reach now only. */
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DataPanelSpec } from '../../api/types';
import { StubApi } from '../../api/StubApi';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { flush, openBoard, ready, show, T13 } from '../../test/boardPanelKit';
import { panelOf } from '../../test/boardTestKit';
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
  cleanup();
  vi.restoreAllMocks();
  uninstallIntersectionObserver();
});

const panel: DataPanelSpec = {
  id: 'p-1',
  title: 'Now',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  query: { lang: 'promql', text: 'up' },
  vis: { kind: 'stat' },
};

/** The board over `search`, every answer without its last `lateMs`. */
async function open(search: string, lateMs: number): Promise<Element | null> {
  const t = openBoard([panel], { search, now: T13 });
  t.range.mockImplementation(async (tenant, req, signal) => {
    const r = await StubApi.prototype.queryRange.call(t.api, tenant, req, signal);
    return {
      ...r,
      series: r.series.map((s) => {
        const n = s.timestamps.filter((x) => x <= T13 - lateMs).length;
        return { ...s, timestamps: s.timestamps.slice(0, n), values: s.values.slice(0, n) };
      }),
    };
  });
  await ready('Now');
  show('Now');
  await waitFor(() => {
    expect(panelOf('Now').dataset['panelState']).toBe('frame');
  });
  await flush();
  return panelOf('Now').querySelector('[data-age-note]');
}

describe('the age of a panel’s newest value', () => {
  it('30 days up to now: how long ago, with the exact time for a pointer and a screen reader', async () => {
    const note = await open('from=now-30d&to=now&refresh=off&tz=UTC', 3 * 3_600_000);
    expect(note).toHaveTextContent(/^3 h ago$/);
    expect(note).toHaveAttribute('role', 'note');
    expect(note).toHaveAccessibleName('Newest value: 19 Nov 2026, 10:00:00 UTC (3 h ago)');
    expect(note).toHaveAttribute('title', 'Newest value: 19 Nov 2026, 10:00:00 UTC (3 h ago)');
  });

  it('nothing for a current value, nor for a range in the past', async () => {
    expect(await open('from=now-1h&to=now&refresh=off', 0)).toBeNull();
    cleanup();
    const past = 'from=2026-10-20T13:00:00.000Z&to=2026-11-19T13:00:00.000Z&refresh=off';
    expect(await open(past, 3 * 3_600_000)).toBeNull();
  });
});
