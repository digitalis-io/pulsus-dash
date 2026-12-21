/**
 * unit:lazy-dialog-race (#752 review r2): a close asked of an on-demand dialog's shell (Cancel,
 * Escape, a click outside) ends the request at once, before the shell's exit animation ends. An
 * import that resolves during that animation renders nothing: not the panel editor, the widget
 * editor nor the alert dialogs. `ModalDialog` is replaced by one whose exit the test ends by hand.
 */
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  panelEditorLoader,
  PanelEditorSlot,
  WidgetEditorSlot,
  widgetEditorLoader,
} from './lazyEditors';
import { panelAlertDialogLoader } from './PanelAlertAuthoring';
import type { DialogLoader } from './lazyDialog';
import { dialogLoader, LazyDialog } from './lazyDialog';

/** The transitions `LazyDialog` starts (#752 review r3: the ready dialog renders in one). */
const transitions = vi.hoisted(() => ({ count: 0 }));

vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  return {
    ...real,
    startTransition: (run: () => void) => {
      transitions.count += 1;
      real.startTransition(run);
    },
  };
});

/** The exits that have started; `end()` plays them out (the animation's end). */
const exits: (() => void)[] = [];

vi.mock('../../kit/Dialog', async (original) => {
  const real = await original<typeof import('../../kit/Dialog')>();
  return {
    ...real,
    ModalDialog: (p: {
      title: string;
      isOpen: boolean;
      busy?: boolean;
      children: ReactNode;
      onOpenChange: (open: boolean) => void;
      onCloseRequest?: () => boolean;
    }) =>
      p.isOpen ? (
        <div role="dialog" aria-label={p.title} aria-busy={p.busy === true ? 'true' : undefined}>
          {p.children}
          <button
            type="button"
            onClick={() => {
              if (p.onCloseRequest !== undefined && !p.onCloseRequest()) return;
              exits.push(() => {
                p.onOpenChange(false);
              });
            }}
          >
            Ask to close
          </button>
        </div>
      ) : null,
  };
});

function end(): void {
  act(() => {
    for (const run of exits.splice(0)) run();
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 3; i++) {
    await act(async () => {
      await new Promise((r) => {
        setTimeout(r, 0);
      });
    });
  }
}

function held() {
  let release: () => void = () => undefined;
  const promise = new Promise<() => ReactNode>((resolve) => {
    release = () => {
      resolve(() => <p>the loaded dialog</p>);
    };
  });
  return { importer: () => promise, release };
}

beforeEach(() => {
  exits.length = 0;
  transitions.count = 0;
});

afterEach(() => {
  panelEditorLoader.reset();
  widgetEditorLoader.reset();
  panelAlertDialogLoader.reset();
});

const LOADERS: readonly [string, DialogLoader<object>][] = [
  ['panel editor', panelEditorLoader as unknown as DialogLoader<object>],
  ['widget editor', widgetEditorLoader as unknown as DialogLoader<object>],
  ['alert dialogs', panelAlertDialogLoader as unknown as DialogLoader<object>],
];

describe('unit:lazy-dialog-race', () => {
  for (const [what, loader] of LOADERS) {
    it(`${what}: an import resolving during the shell's exit opens nothing`, async () => {
      const h = held();
      loader.reset(h.importer as never);
      const onClose = vi.fn();
      const { unmount } = render(
        <LazyDialog loader={loader} props={{}} title="Shell" failed="failed" onClose={onClose} />,
      );
      expect(screen.getByRole('dialog', { name: 'Shell' })).toHaveAttribute('aria-busy', 'true');
      act(() => {
        screen.getByRole('button', { name: 'Ask to close' }).click();
      });
      // The chunk arrives while the exit plays.
      act(() => {
        h.release();
      });
      await flush();
      expect(screen.queryByText('the loaded dialog')).toBeNull();
      end();
      expect(onClose).toHaveBeenCalledTimes(1);
      await flush();
      expect(screen.queryByText('the loaded dialog')).toBeNull();
      unmount();
    });
  }

  it('the slots pass the editors’ close through the same request', async () => {
    // A slot is the dialog's `LazyDialog`: its close is the editor's `onClose`.
    const h = held();
    const loader = dialogLoader<object>(h.importer as never);
    const onClose = vi.fn();
    render(<LazyDialog loader={loader} props={{}} title="Shell" failed="f" onClose={onClose} />);
    act(() => {
      screen.getByRole('button', { name: 'Ask to close' }).click();
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      h.release();
    });
    await flush();
    expect(screen.queryByText('the loaded dialog')).toBeNull();
    end();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(PanelEditorSlot).toBeTypeOf('function');
    expect(WidgetEditorSlot).toBeTypeOf('function');
  });

  it('the arrived dialog renders in a transition (#111, PRF-005), as BoardPage opens it', async () => {
    const h = held();
    const loader = dialogLoader<object>(h.importer as never);
    render(<LazyDialog loader={loader} props={{}} title="Shell" failed="f" onClose={vi.fn()} />);
    expect(transitions.count).toBe(0);
    act(() => {
      h.release();
    });
    await flush();
    expect(screen.getByText('the loaded dialog')).toBeTruthy();
    expect(transitions.count).toBe(1);
  });

  it('a close asked while the arrived dialog’s render is pending still wins', async () => {
    const h = held();
    const loader = dialogLoader<object>(h.importer as never);
    const onClose = vi.fn();
    render(<LazyDialog loader={loader} props={{}} title="Shell" failed="f" onClose={onClose} />);
    await act(async () => {
      h.release();
      // The import has resolved and its transition is queued; the close comes before it commits.
      await Promise.resolve();
      await Promise.resolve();
      screen.getByRole('button', { name: 'Ask to close' }).click();
    });
    await flush();
    expect(screen.queryByText('the loaded dialog')).toBeNull();
    end();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
