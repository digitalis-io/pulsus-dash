/**
 * The draggable value handle (#673 §3.4; ALR-095 "↑ 1 %", VIZ-059, r1 #3): exact key steps of the
 * axis span, clamped; a drag that reports every move, writes its value once a frame and commits
 * once on release; Esc during a drag cancels it.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LINEAR } from '../vis/axes';
import { ValueHandle } from './ValueHandle';
import { summaryOf } from '../test/backtestKit';

afterEach(cleanup);

function handle(min: number, max: number, value: number) {
  const onLive = vi.fn<(v: number) => void>();
  const onCommit = vi.fn<(v: number) => void>();
  const onCancel = vi.fn<() => void>();
  render(
    <div>
      <ValueHandle
        kind="alert"
        health="degraded"
        value={value}
        summary={summaryOf(min, max)}
        scale={LINEAR}
        label="Alert threshold"
        text={(v) => `> ${String(v)}`}
        onLive={onLive}
        onCommit={onCommit}
        onCancel={onCancel}
      />
    </div>,
  );
  return {
    slider: screen.getByRole('slider', { name: 'Alert threshold' }),
    onLive,
    onCommit,
    onCancel,
  };
}

/** Runs the pending animation frames. */
async function frame(): Promise<void> {
  await act(async () => {
    await new Promise((r) =>
      requestAnimationFrame(() => {
        r(null);
      }),
    );
  });
}

describe('ValueHandle (#673 §3.4)', () => {
  it('handle keys and drag', async () => {
    const cases: [number, number, number, number, number][] = [
      [0, 3, 1.5, 1.53, 1.8],
      [0, 123, 50, 51.23, 62.3],
      [0, 0.37, 0.1, 0.1037, 0.137],
    ];
    for (const [min, max, at, up, big] of cases) {
      const h = handle(min, max, at);
      fireEvent.keyDown(h.slider, { key: 'ArrowUp' });
      expect(h.onCommit).toHaveBeenLastCalledWith(up);
      cleanup();
      const s = handle(min, max, at);
      fireEvent.keyDown(s.slider, { key: 'ArrowUp', shiftKey: true });
      expect(s.onCommit).toHaveBeenLastCalledWith(big);
      cleanup();
    }
    const top = handle(0, 0.37, 0.369);
    fireEvent.keyDown(top.slider, { key: 'ArrowUp' });
    expect(top.onCommit).toHaveBeenLastCalledWith(0.37);
    cleanup();
    const atTop = handle(0, 0.37, 0.37);
    fireEvent.keyDown(atTop.slider, { key: 'ArrowUp' });
    expect(atTop.onCommit).toHaveBeenLastCalledWith(0.37);
    cleanup();
    const bottom = handle(0, 0.37, 0);
    fireEvent.keyDown(bottom.slider, { key: 'ArrowDown' });
    expect(bottom.onCommit).toHaveBeenLastCalledWith(0);
    cleanup();

    // Drag 1.5 → 1.8 on 0–3 over y 10–210: 1.8 is at y 90.
    const d = handle(0, 3, 1.5);
    fireEvent.pointerDown(d.slider, { pointerId: 1, clientY: 110, button: 0 });
    for (const y of [104, 98, 92, 90])
      fireEvent.pointerMove(d.slider, { pointerId: 1, clientY: y });
    expect(d.onLive).toHaveBeenCalledTimes(4);
    expect(d.onLive).toHaveBeenLastCalledWith(1.8);
    await frame();
    expect(d.slider.getAttribute('aria-valuenow')).toBe('1.8');
    expect(d.slider.getAttribute('aria-valuetext')).toBe('> 1.8');
    fireEvent.pointerUp(d.slider, { pointerId: 1, clientY: 90 });
    expect(d.onCommit).toHaveBeenCalledTimes(1);
    expect(d.onCommit).toHaveBeenCalledWith(1.8);
    cleanup();

    const e = handle(0, 3, 1.5);
    fireEvent.pointerDown(e.slider, { pointerId: 1, clientY: 110, button: 0 });
    fireEvent.pointerMove(e.slider, { pointerId: 1, clientY: 90 });
    fireEvent.keyDown(e.slider, { key: 'Escape' });
    expect(e.onCancel).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(e.slider, { pointerId: 1, clientY: 90 });
    expect(e.onCommit).not.toHaveBeenCalled();
  });
});
