/**
 * A style edit is in the draft at the keystroke (plan #411 §4.1, P2, P3; review r3 #8): the save
 * shortcut or a close that saves, in the same tick as the last key, sends it; only the preview is
 * debounced.
 */
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StubApi } from '../../api/StubApi';
import type { DataPanelSpec, PanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { editorInEdit, editorOn, openBoard, ready, settled, show } from '../../test/boardPanelKit';
import { panel, panelOf } from '../../test/boardTestKit';
import { fakeEditorSource } from '../../test/fakeEditor';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { F } from '../../test/fakePromSource';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { R_A } from '../../test/rangeFixtures';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));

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

const LINE: DataPanelSpec = {
  ...panel('p-1', 'Requests', 'http_requests_total'),
  vis: { kind: 'line' },
};

async function board(panels: readonly PanelSpec[]) {
  const t = openBoard(panels);
  t.range.mockResolvedValue(R_A);
  const save = vi.spyOn(t.api, 'saveBoard');
  await ready('Requests');
  show('Requests');
  await settled(t, 'Requests');
  return { t, save };
}

const savedPanel = (save: {
  readonly mock: { readonly calls: Parameters<StubApi['saveBoard']>[] };
}): DataPanelSpec | undefined => {
  const p = save.mock.calls.at(-1)?.[3].panels[0];
  return p !== undefined && 'query' in p ? (p as DataPanelSpec) : undefined;
};

describe('style edits reach the save at once (#411)', () => {
  it('P2: type in Width, then the save shortcut in the same tick', async () => {
    const { t, save } = await board([LINE]);
    const d = await editorInEdit(t, 'Requests');
    const width = await within(d).findByRole('textbox', { name: 'Width' });
    fireEvent.change(width, { target: { value: '3' } });
    fireEvent.keyDown(width, { key: 's', code: 'KeyS', ctrlKey: true });
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    const p = savedPanel(save);
    expect(p?.vis.options?.lineWidth).toBe(3);
    cleanup();
    if (p === undefined) return;
    const again = await board([p]);
    const d2 = await editorInEdit(again.t, 'Requests');
    expect(await within(d2).findByRole('textbox', { name: 'Width' })).toHaveValue('3');
  });

  it('P3: type in Point size, then Esc in the same tick saves on close', async () => {
    const { t, save } = await board([LINE]);
    const d = await editorOn(t, 'Requests');
    const size = await within(d).findByRole('textbox', { name: 'Point size' });
    fireEvent.change(size, { target: { value: '8' } });
    fireEvent.keyDown(size, { key: 'Escape', code: 'Escape' });
    await waitFor(() => {
      expect(save).toHaveBeenCalledTimes(1);
    });
    const p = savedPanel(save);
    expect(p?.vis.options?.pointSize).toBe(8);
    cleanup();
    if (p === undefined) return;
    await board([p]);
    await waitFor(() => {
      expect(panelOf('Requests').dataset['panelStyle']).toContain('"pointSize":8');
    });
    expect(screen.getByRole('heading', { level: 3, name: 'Requests' })).toBeInTheDocument();
  });
});
