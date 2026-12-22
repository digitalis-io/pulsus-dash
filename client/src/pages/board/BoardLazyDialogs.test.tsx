/**
 * unit:board-lazy-dialogs (#752 review r1): the panel editor, the widget editor and the panel's
 * alert dialogs load on demand. While a chunk loads, the dialog's modal shell shows at once, with
 * focus inside it, "Loading editor…" and a Cancel that, like Escape, closes it; a chunk that
 * arrives after a cancel opens nothing. A failed import shows its notice in the same shell, with
 * Retry and Close, never "reload"; Close returns to the board with its draft, which still saves.
 */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelSpec } from '../../api/types';
import { resetQueryLanguages } from '../../boards/useQueryLanguage';
import { flush, openBoard, openMenu, ready } from '../../test/boardPanelKit';
import { panel } from '../../test/boardTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import { boardOverlays, overlayRule } from '../../test/overlayFixtures';
import { panelEditorLoader, widgetEditorLoader } from './lazyEditors';
import { panelAlertDialogLoader } from './PanelAlertAuthoring';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.setConfig({ testTimeout: 60_000 });

beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  resetQueryLanguages();
  panelEditorLoader.reset();
  widgetEditorLoader.reset();
  panelAlertDialogLoader.reset();
});

afterEach(() => {
  uninstallIntersectionObserver();
  panelEditorLoader.reset();
  widgetEditorLoader.reset();
  panelAlertDialogLoader.reset();
});

/** An import held until `release` (the real module) or `fail`. */
function held<T>(real: () => Promise<T>) {
  let release: () => void = () => undefined;
  let fail: () => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    release = () => {
      void real().then(resolve);
    };
    fail = () => {
      reject(new Error('chunk failed to load'));
    };
  });
  return { importer: () => promise, release, fail };
}

const TEXT: PanelSpec = {
  id: 'p-2',
  title: 'Notes',
  grid: { x: 6, y: 0, w: 6, h: 8 },
  vis: { kind: 'text', options: { mode: 'markdown', content: 'x' } },
} as unknown as PanelSpec;

const shell = (name: string) => screen.findByRole('dialog', { name });

async function expectPending(name: string): Promise<HTMLElement> {
  const d = await shell(name);
  expect(d).toHaveTextContent('Loading editor…');
  expect(d).toHaveAttribute('aria-busy', 'true');
  expect(within(d).getByRole('button', { name: 'Cancel' })).toBeTruthy();
  await waitFor(() => {
    expect(d.contains(document.activeElement)).toBe(true);
  });
  return d;
}

describe('unit:board-lazy-dialogs pending', () => {
  it('panel editor: the shell at once; Escape closes it; a late chunk opens nothing', async () => {
    const h = held(async () => (await import('./PanelEditor')).PanelEditor);
    panelEditorLoader.reset(h.importer);
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Edit panel' }));
    await expectPending('Edit panel');
    await t.user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit panel' })).toBeNull();
    });
    act(() => {
      h.release();
    });
    await flush();
    expect(screen.queryByRole('dialog', { name: 'Edit panel' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Title' })).toBeNull();
  });

  it('panel editor: the chunk arrives and the editor takes the shell’s place', async () => {
    const h = held(async () => (await import('./PanelEditor')).PanelEditor);
    panelEditorLoader.reset(h.importer);
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Edit panel' }));
    await expectPending('Edit panel');
    act(() => {
      h.release();
    });
    // The shell's element goes and the editor's own dialog takes its place.
    const title = await screen.findByRole('textbox', { name: 'Title' });
    const d = screen.getByRole('dialog', { name: 'Edit panel' });
    expect(d.contains(title)).toBe(true);
    expect(d).not.toHaveTextContent('Loading editor…');
  });

  it('widget editor: Cancel closes the shell; a late chunk opens nothing', async () => {
    const h = held(async () => (await import('./WidgetEditor')).WidgetEditor);
    widgetEditorLoader.reset(h.importer);
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line'), TEXT]);
    await ready('Latency', 'Notes');
    await openMenu(t, 'Notes');
    await t.user.click(screen.getByRole('menuitem', { name: 'Edit panel' }));
    const d = await expectPending('Edit text panel');
    await t.user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit text panel' })).toBeNull();
    });
    act(() => {
      h.release();
    });
    await flush();
    expect(screen.queryByRole('dialog', { name: 'Edit text panel' })).toBeNull();
  });

  it('alert dialog: the shell at once; Cancel before arrival; a late chunk opens nothing', async () => {
    const h = held(async () => (await import('./PanelAlertDialogs')).PanelAlertDialog);
    panelAlertDialogLoader.reset(h.importer);
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
    const d = await expectPending('Alert editing');
    await t.user.click(within(d).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Alert editing' })).toBeNull();
    });
    act(() => {
      h.release();
    });
    await flush();
    expect(screen.queryByRole('dialog', { name: /^New alert/ })).toBeNull();
  });

  it('alert dialog: the chunk arrives and the alert window opens', async () => {
    const h = held(async () => (await import('./PanelAlertDialogs')).PanelAlertDialog);
    panelAlertDialogLoader.reset(h.importer);
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
    await expectPending('Alert editing');
    act(() => {
      h.release();
    });
    expect(await screen.findByRole('dialog', { name: 'New alert · Latency' })).toBeTruthy();
  });
});

describe('unit:board-lazy-dialogs failed import', () => {
  it('a dirty board: the notice in the shell, Close, and the board still saves', async () => {
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await t.user.click(await screen.findByRole('button', { name: 'Edit board' }));
    await t.user.click(await screen.findByRole('button', { name: 'Add section' }));
    panelEditorLoader.reset(() => Promise.reject(new Error('chunk failed to load')));
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Edit panel' }));
    const d = await shell('Edit panel');
    const alert = await within(d).findByRole('alert');
    expect(alert).toHaveTextContent('Your changes to this board are kept while this page is open');
    expect(d.textContent).not.toMatch(/reload/i);
    expect(d).not.toHaveAttribute('aria-busy', 'true');
    expect(within(d).getByRole('button', { name: 'Retry' })).toBeTruthy();
    await t.user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Edit panel' })).toBeNull();
    });
    await t.user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Save status' })).toHaveTextContent('Saved');
    });
    const saved = await t.api.getBoard('demo', 'b-1');
    expect(saved.spec.sections).toHaveLength(1);
  });

  it('Retry imports again and opens the editor', async () => {
    let tries = 0;
    panelEditorLoader.reset(async () => {
      tries += 1;
      if (tries === 1) throw new Error('chunk failed to load');
      return (await import('./PanelEditor')).PanelEditor;
    });
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: 'Edit panel' }));
    const d = await shell('Edit panel');
    await within(d).findByRole('alert');
    await t.user.click(within(d).getByRole('button', { name: 'Retry' }));
    const title = await screen.findByRole('textbox', { name: 'Title' });
    expect(screen.getByRole('dialog', { name: 'Edit panel' }).contains(title)).toBe(true);
    expect(tries).toBe(2);
  });

  it('alert dialog: the notice with Retry and Close, never reload', async () => {
    panelAlertDialogLoader.reset(() => Promise.reject(new Error('chunk failed to load')));
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
    const d = await shell('Alert editing');
    await within(d).findByRole('alert');
    expect(d.textContent).not.toMatch(/reload/i);
    await t.user.click(within(d).getByRole('button', { name: 'Close' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Alert editing' })).toBeNull();
    });
  });
});

/**
 * #752 review r2: each on-demand dialog and an opener of it. The shell's focus goes into the real
 * dialog when the chunk arrives, and after Cancel it returns to the opener: the panel's menu button
 * (the panel menu's item has closed with the menu), as the editors' own close does.
 */
interface Opener {
  readonly what: string;
  readonly loader:
    typeof panelEditorLoader | typeof widgetEditorLoader | typeof panelAlertDialogLoader;
  readonly real: () => Promise<unknown>;
  readonly panels: readonly PanelSpec[];
  readonly titles: readonly string[];
  readonly open: (t: ReturnType<typeof openBoard>) => Promise<void>;
  readonly shell: string;
  readonly dialog: string;
  /** Where focus goes after Cancel. */
  readonly returnTo: string;
}

const THRESHOLDS: PanelSpec = {
  ...panel('p-3', 'CPU', 'avg(cpu)', 'line'),
  vis: {
    kind: 'line',
    thresholds: { direction: 'above', steps: [{ value: 95, state: 'failing', label: '' }] },
  },
};

const menuItem =
  (title: string, item: string | RegExp) =>
  async (t: ReturnType<typeof openBoard>): Promise<void> => {
    await openMenu(t, title);
    await t.user.click(screen.getByRole('menuitem', { name: item }));
  };

const OPENERS: readonly Opener[] = [
  {
    what: 'panel editor (panel menu)',
    loader: panelEditorLoader,
    real: async () => (await import('./PanelEditor')).PanelEditor,
    panels: [panel('p-1', 'Latency', 'up', 'line')],
    titles: ['Latency'],
    open: menuItem('Latency', 'Edit panel'),
    shell: 'Edit panel',
    dialog: 'Edit panel',
    returnTo: 'Panel menu: Latency',
  },
  {
    what: 'widget editor (panel menu)',
    loader: widgetEditorLoader,
    real: async () => (await import('./WidgetEditor')).WidgetEditor,
    panels: [panel('p-1', 'Latency', 'up', 'line'), TEXT],
    titles: ['Latency', 'Notes'],
    open: menuItem('Notes', 'Edit panel'),
    shell: 'Edit text panel',
    dialog: 'Edit text panel',
    returnTo: 'Panel menu: Notes',
  },
  {
    what: 'alert window (Add alert…)',
    loader: panelAlertDialogLoader,
    real: async () => (await import('./PanelAlertDialogs')).PanelAlertDialog,
    panels: [panel('p-1', 'Latency', 'up', 'line')],
    titles: ['Latency'],
    open: menuItem('Latency', /^Add alert…/),
    shell: 'Alert editing',
    dialog: 'New alert · Latency',
    returnTo: 'Panel menu: Latency',
  },
  {
    what: 'promote dialog (Promote thresholds to alerts…)',
    loader: panelAlertDialogLoader,
    real: async () => (await import('./PanelAlertDialogs')).PanelAlertDialog,
    panels: [panel('p-1', 'Latency', 'up', 'line'), THRESHOLDS],
    titles: ['Latency', 'CPU'],
    open: menuItem('CPU', /^Promote thresholds to alerts…/),
    shell: 'Alert editing',
    dialog: 'Promote thresholds to alerts',
    returnTo: 'Panel menu: CPU',
  },
];

/** The focused element as a comparable label: its accessible name, else its tag. */
function focused(): string {
  const el = document.activeElement;
  if (el === null || el === document.body) return 'body';
  return el.getAttribute('aria-label') ?? el.textContent;
}

describe('unit:board-lazy-dialogs focus (#752 review r2)', () => {
  for (const o of OPENERS) {
    it(`${o.what}: focus goes into the real dialog as its chunk arrives`, async () => {
      const h = held(o.real);
      o.loader.reset(h.importer as never);
      const t = openBoard(o.panels);
      await ready(...o.titles);
      await o.open(t);
      await expectPending(o.shell);
      act(() => {
        h.release();
      });
      await waitFor(() => {
        const d = screen.getByRole('dialog', { name: o.dialog });
        expect(d).not.toHaveAttribute('aria-busy', 'true');
        expect(d.contains(document.activeElement)).toBe(true);
      });
      await flush();
      const d = screen.getByRole('dialog', { name: o.dialog });
      expect(d.contains(document.activeElement)).toBe(true);
    });

    it(`${o.what}: after Cancel, focus returns to the opener`, async () => {
      const h = held(o.real);
      o.loader.reset(h.importer as never);
      const t = openBoard(o.panels);
      await ready(...o.titles);
      await o.open(t);
      const s = await expectPending(o.shell);
      await t.user.click(within(s).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => {
        expect(screen.queryByRole('dialog', { name: o.shell })).toBeNull();
      });
      await waitFor(() => {
        expect(focused()).toBe(o.returnTo);
      });
      await flush();
      expect(focused()).toBe(o.returnTo);
    });
  }
});

/**
 * #752 review r3: an alert dialog gives the focus back to its opener's panel menu button when it
 * closes (the menu item or the alert list's button that opened it has gone with its popover),
 * whether it opened through the loading shell or with its chunk already in: the shell's own
 * elements, gone with the swap, are no restore target.
 */
const DRIFTED = overlayRule({
  uid: 'r-2',
  title: 'checkout errors',
  severity: 'SEV3',
  panels: [{ panel: 'p-1', refs: ['A'], link: { state: 'drifted', drift: 'panel' } }],
});

interface AlertOpener {
  readonly what: string;
  readonly panels: readonly PanelSpec[];
  readonly titles: readonly string[];
  readonly overlays: boolean;
  readonly open: (t: ReturnType<typeof openBoard>) => Promise<void>;
  readonly dialog: string | RegExp;
  readonly returnTo: string;
}

const ALERT_OPENERS: readonly AlertOpener[] = [
  {
    what: 'alert window (Add alert…)',
    panels: [panel('p-1', 'Latency', 'up', 'line')],
    titles: ['Latency'],
    overlays: false,
    open: menuItem('Latency', /^Add alert…/),
    dialog: 'New alert · Latency',
    returnTo: 'Panel menu: Latency',
  },
  {
    what: 'promote dialog',
    panels: [panel('p-1', 'Latency', 'up', 'line'), THRESHOLDS],
    titles: ['Latency', 'CPU'],
    overlays: false,
    open: menuItem('CPU', /^Promote thresholds to alerts…/),
    dialog: 'Promote thresholds to alerts',
    returnTo: 'Panel menu: CPU',
  },
  {
    what: 'link dialog (Compare)',
    panels: [panel('p-1', 'Latency', 'up', 'line')],
    titles: ['Latency'],
    overlays: true,
    open: async (t) => {
      await openMenu(t, 'Latency');
      await t.user.click(screen.getByRole('menuitem', { name: 'Alerts (1)' }));
      const list = await screen.findByRole('dialog', { name: 'Alerts: Latency' });
      await t.user.click(within(list).getByRole('button', { name: 'Compare' }));
    },
    dialog: /^Compare · /,
    returnTo: 'Panel menu: Latency',
  },
];

function openAlertBoard(o: AlertOpener) {
  const t = openBoard(o.panels);
  if (o.overlays) {
    vi.spyOn(t.api, 'getBoardAlertOverlays').mockResolvedValue(boardOverlays([DRIFTED]));
  }
  return t;
}

/** Opens the dialog, waits for the real one, closes it with Escape; the focus after it. */
async function closeReal(
  t: ReturnType<typeof openBoard>,
  o: Pick<AlertOpener, 'open' | 'dialog'>,
  opened = false,
): Promise<string> {
  if (!opened) await o.open(t);
  await waitFor(() => {
    const d = screen.getByRole('dialog', { name: o.dialog });
    expect(d).not.toHaveAttribute('aria-busy', 'true');
    expect(d.contains(document.activeElement)).toBe(true);
  });
  await t.user.keyboard('{Escape}');
  await waitFor(() => {
    expect(screen.queryByRole('dialog', { name: o.dialog })).toBeNull();
  });
  // The dialog's restore and the board's run after the close, a frame later: wait for focus to
  // land somewhere, else report it lost.
  await waitFor(() => {
    expect(focused()).not.toBe('body');
  }).catch(() => undefined);
  await flush();
  return focused();
}

describe('unit:board-lazy-dialogs alert focus after close (#752 review r3)', () => {
  for (const o of ALERT_OPENERS) {
    it(`${o.what}: its close returns focus to the opener, loaded or through the shell`, async () => {
      // Loaded already (the board kit preloads it).
      const loaded = openAlertBoard(o);
      await ready(...o.titles);
      expect(await closeReal(loaded, o)).toBe(o.returnTo);
      loaded.view.unmount();

      const h = held(async () => (await import('./PanelAlertDialogs')).PanelAlertDialog);
      panelAlertDialogLoader.reset(h.importer);
      const t = openAlertBoard(o);
      await ready(...o.titles);
      const opening = o.open(t);
      await expectPending('Alert editing');
      act(() => {
        h.release();
      });
      await opening;
      expect(await closeReal(t, o, true)).toBe(o.returnTo);
    });
  }

  it('after Retry succeeds: focus goes into the alert window, and back to the opener on close', async () => {
    let online = false;
    panelAlertDialogLoader.reset(async () => {
      if (!online) throw new Error('chunk failed to load');
      return (await import('./PanelAlertDialogs')).PanelAlertDialog;
    });
    const t = openBoard([panel('p-1', 'Latency', 'up', 'line')]);
    await ready('Latency');
    await openMenu(t, 'Latency');
    await t.user.click(screen.getByRole('menuitem', { name: /^Add alert…/ }));
    const s = await shell('Alert editing');
    await within(s).findByRole('alert');
    online = true;
    await t.user.click(within(s).getByRole('button', { name: 'Retry' }));
    const after = await closeReal(
      t,
      { open: menuItem('Latency', /^Add alert…/), dialog: 'New alert · Latency' },
      true,
    );
    expect(after).toBe('Panel menu: Latency');
  });
});
