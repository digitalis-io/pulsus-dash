// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { whenLanded } from './Chart3DWorkspace';

/** An element in a modal whose zoom runs until `land`. */
function zooming(): { el: HTMLElement; land: () => Promise<void> } {
  let done: () => void = () => undefined;
  const finished = new Promise<void>((r) => {
    done = r;
  });
  const modal = document.createElement('div');
  const el = document.createElement('div');
  modal.append(el);
  Object.assign(modal, { getAnimations: () => [{ finished }] });
  Object.assign(el, { getAnimations: () => [] });
  return {
    el,
    land: async () => {
      done();
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  delete document.documentElement.dataset['motion'];
});

describe('unit:workspace-3d-landed', () => {
  it('with motion: only once the modal has landed', async () => {
    document.documentElement.dataset['motion'] = 'full';
    const { el, land } = zooming();
    const fn = vi.fn();
    whenLanded(el, fn);
    await vi.advanceTimersByTimeAsync(300);
    expect(fn).not.toHaveBeenCalled();
    await land();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('by one second at the latest, once; never after it is cancelled', async () => {
    document.documentElement.dataset['motion'] = 'full';
    const { el, land } = zooming();
    const [late, cancelled] = [vi.fn(), vi.fn()];
    whenLanded(el, late);
    whenLanded(el, cancelled)();
    await vi.advanceTimersByTimeAsync(1_000);
    await land();
    expect(late).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('under reduced motion: at once', () => {
    document.documentElement.dataset['motion'] = 'reduced';
    const fn = vi.fn();
    whenLanded(zooming().el, fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
