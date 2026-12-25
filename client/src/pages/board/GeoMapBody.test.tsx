/**
 * `unit:geo-chunk-failed` (T24-095; plan #234 Part 3 §4.10): a board with a geomap and a line panel;
 * the `GeoMapFrame` chunk's import rejects once, or twice, after which Retry stays beside Reload the
 * page (#769). The line panel and the header stay usable throughout.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { panel } from '../../test/boardTestKit';
import { openBoard, ready, show } from '../../test/boardPanelKit';
import { geoMapLoader } from './GeoMapBody';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
});
afterEach(() => {
  uninstallIntersectionObserver();
  vi.restoreAllMocks();
  geoMapLoader.reset();
});

const PANELS = [
  { ...panel('p-1', 'Map', 'up'), vis: { kind: 'geomap' as const } },
  { ...panel('p-2', 'Line', 'up'), vis: { kind: 'line' as const } },
];

async function flushAll(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

/** The board with the map's chunk failing until `online`; how often it was imported. */
async function failing() {
  const chunk = {
    online: false,
    imports: 0,
  };
  geoMapLoader.reset(async () => {
    chunk.imports += 1;
    if (!chunk.online) throw new Error('chunk failed');
    return (await import('../../charts/GeoMapFrame')).default;
  });
  openBoard(PANELS);
  await ready('Map', 'Line');
  show('Map', 'Line');
  await flushAll();
  expect(await screen.findByText("Map couldn't load")).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 3, name: 'Line' })).toBeInTheDocument();
  return chunk;
}
const drawn = () => document.querySelector('[data-panel-id="p-1"] [data-geomap]');

describe('unit:geo-chunk-failed', () => {
  it('(a) once: the error with Retry, the line panel renders; Retry imports again', async () => {
    const chunk = await failing();
    expect(drawn()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reload the page' })).toBeNull();
    const before = chunk.imports;
    chunk.online = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flushAll();
    expect(chunk.imports).toBe(before + 1);
    expect(screen.queryByText("Map couldn't load")).toBeNull();
    await waitFor(() => {
      expect(drawn()).not.toBeNull();
    });
  });

  it('(b) twice: Retry stays beside Reload the page, and renders the map', async () => {
    const chunk = await failing();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await flushAll();
    expect(screen.getByRole('button', { name: 'Reload the page' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('A new version may have been released');
    chunk.online = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(drawn()).not.toBeNull();
    });
    expect(screen.queryByText("Map couldn't load")).toBeNull();
  });
});
