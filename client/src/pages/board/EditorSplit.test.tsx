import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SPLITS,
  readSplits,
  SplitHandle,
  splitKey,
  useEditorSplits,
  type EditorSplits,
} from './EditorSplit';

const KEY = 'pulsus-dash.editor.splits';

function Harness() {
  const [splits, set] = useEditorSplits();
  return (
    <>
      <SplitHandle
        which="preview"
        label="Preview height"
        value={splits.preview}
        container={() => null}
        onChange={set}
      />
      <SplitHandle
        which="main"
        label="Column width"
        value={splits.main}
        container={() => null}
        onChange={set}
      />
    </>
  );
}

describe('editor splits (2026-12-01)', () => {
  afterEach(() => {
    sessionStorage.clear();
  });

  it('defaults to a 40 % preview and a 62 % left column', () => {
    expect(readSplits()).toEqual(DEFAULT_SPLITS);
  });

  it('clamps stored values and ignores bad ones', () => {
    sessionStorage.setItem(KEY, JSON.stringify({ preview: 5, main: 'x' }));
    expect(readSplits()).toEqual({ preview: 0.8, main: DEFAULT_SPLITS.main });
    sessionStorage.setItem(KEY, '{');
    expect(readSplits().preview).toBeGreaterThan(0);
  });

  it('steps by 2 %, 10 % with Shift, and Home and End go to the bounds', () => {
    expect(splitKey('ArrowDown', false, 0.4, 'preview')).toBeCloseTo(0.42);
    expect(splitKey('ArrowUp', true, 0.4, 'preview')).toBeCloseTo(0.3);
    expect(splitKey('ArrowRight', false, 0.62, 'main')).toBeCloseTo(0.64);
    expect(splitKey('ArrowDown', false, 0.62, 'main')).toBeNull();
    expect(splitKey('Home', false, 0.4, 'preview')).toBe(0.15);
    expect(splitKey('End', false, 0.62, 'main')).toBe(0.75);
    expect(splitKey('Enter', false, 0.4, 'preview')).toBeNull();
  });

  it('is a focusable separator whose keys move it and are kept for the session', () => {
    const { unmount } = render(<Harness />);
    const sep = screen.getByRole('separator', { name: 'Preview height' });
    expect(sep).toHaveAttribute('tabindex', '0');
    expect(sep).toHaveAttribute('aria-orientation', 'horizontal');
    expect(sep).toHaveAttribute('aria-valuenow', '40');
    act(() => {
      fireEvent.keyDown(sep, { key: 'ArrowDown' });
    });
    expect(sep).toHaveAttribute('aria-valuenow', '42');
    const col = screen.getByRole('separator', { name: 'Column width' });
    expect(col).toHaveAttribute('aria-orientation', 'vertical');
    act(() => {
      fireEvent.keyDown(col, { key: 'End' });
    });
    unmount();
    const stored = JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as EditorSplits;
    expect(stored.preview).toBeCloseTo(0.42);
    expect(stored.main).toBe(0.75);
    // The next editor opens with the session's splits.
    render(<Harness />);
    expect(screen.getByRole('separator', { name: 'Preview height' })).toHaveAttribute(
      'aria-valuenow',
      '42',
    );
  });
});
