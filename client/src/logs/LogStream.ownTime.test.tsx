// unit:log-own-time in a list (T26-012): the stored time gives way only where the line's own one is in sight in this list.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSynthLogApi } from '../dev/logSynth';
import { TimeZoneContext } from '../state/timeZone';
import { installLayout } from '../test/fakeLayout';
import { installResizeObserver, resizeOf } from '../test/fakeResizeObserver';
import { LogPager } from './logPager';
import { LogStream, type LogStreamProps } from './LogStream';

const AT = Date.UTC(2026, 0, 1, 0, 58, 20);
const LINES = {
  first: '2026-01-01T00:58:20.000Z INFO request served',
  json: '{"level":"info","ts":"2026-01-01T00:58:20.000Z","msg":"request served"}',
  thread: 'INFO  [Native-Transport-Requests-12] 2026-01-01 00:58:20,000 ready',
};
const box = { width: 800, height: 400 };
let restore: () => void = () => undefined;
beforeEach(() => {
  installResizeObserver();
  restore = installLayout(box);
});
afterEach(() => {
  cleanup();
  restore();
});

const api = createSynthLogApi({
  entries: Object.values(LINES).map((line, i) => ({
    tsNs: BigInt(AT - i) * 1_000_000n,
    labels: { app: 'checkout', pod: 'checkout-7f9c' },
    line,
  })),
});
async function show(width: number, p: Partial<LogStreamProps> = {}) {
  box.width = width;
  const pager = new LogPager(api, {
    tenant: 'demo',
    query: '{app="checkout"}',
    fromMs: AT - 3_600_000,
    toMs: AT + 1000,
    widthPx: 800,
    direction: 'backward',
  });
  await pager.start();
  const noop = vi.fn();
  render(
    <TimeZoneContext.Provider value="UTC">
      <LogStream
        pager={pager}
        label="Log lines"
        wrap={false}
        onWrapChange={noop}
        onDirectionChange={noop}
        onRerun={noop}
        {...p}
      />
    </TimeZoneContext.Provider>,
  );
}
/** The lines that have the stored time in front. */
const stored = (): string[] =>
  Object.entries(LINES)
    .filter(([, line]) =>
      [...document.querySelectorAll('[data-log-row]')].some(
        (r) =>
          r.querySelector('[data-log-line]')?.textContent === line &&
          r.querySelector('[data-log-time]') !== null,
      ),
    )
    .map(([name]) => name);
const resize = (width: number): void => {
  box.width = width;
  const el = document.querySelector('[data-log-scroller]');
  if (el === null) throw new Error('no list');
  act(() => {
    resizeOf(el, width, box.height);
  });
};

describe('unit:log-own-time in a list', () => {
  // A letter is 7.2 px; nothing stands before the text here.
  it.each([
    [150, ['first', 'json', 'thread']],
    [340, ['json', 'thread']],
    [440, []],
    [520, []],
  ])('a list of %d px', async (width, names) => {
    await show(width);
    expect(stored()).toEqual(names);
  });

  it.each([
    [260, ['first', 'json', 'thread']],
    [340, ['json', 'thread']],
    [440, ['json', 'thread']],
    [520, ['thread']],
    [700, []],
  ])('with labels before the text, a list of %d px', async (width, names) => {
    await show(width, { rowLabels: ['app'] });
    expect(stored()).toEqual(names);
  });

  it('without a width the stored time stays', async () => {
    await show(0);
    expect(stored()).toHaveLength(3);
  });

  it('wrapped, all of a line is drawn, labels or not', async () => {
    await show(340, { wrap: true, rowLabels: ['app', 'pod'] });
    expect(stored()).toEqual([]);
  });

  it('on a phone two rows are drawn, under the labels', async () => {
    await show(340, { compact: true, rowLabels: ['app', 'pod'] });
    expect(stored()).toEqual([]);
    cleanup();
    await show(250, { compact: true });
    expect(stored()).toEqual(['json', 'thread']);
  });

  it('a list that is resized changes by steps, once', async () => {
    await show(440);
    const seen: string[] = [];
    for (let w = 440; w >= 340; w -= 1) {
      resize(w);
      const now = stored().join();
      if (now !== seen.at(-1)) seen.push(now);
    }
    expect(seen).toEqual(['', 'thread', 'json,thread']);
  });
});
