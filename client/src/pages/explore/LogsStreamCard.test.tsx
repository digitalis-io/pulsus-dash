// unit:log-patterns-view (#376 §4.3, §5.1, file E): Explore's Log lines card shows, while Patterns
// is shown, the completeness of the patterns answer in its notice; Lines shows the pager's again
// (T26-049, PRF-031).
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Api } from '../../api/Api';
import { LogPager, type LogPagerInput } from '../../logs/logPager';
import type { LogMode } from '../../logs/patternMode';
import { useLogPagerState } from '../../logs/useLogPager';
import { TimeZoneContext } from '../../state/timeZone';
import { installLayout } from '../../test/fakeLayout';
import { EMPTY_COMPLETENESS } from '../../test/histogramFixtures';
import { logFrame, pageRows, streamsResult } from '../../test/logFrames';
import { patternsR, scriptedPatternsApi } from '../../test/patternsFixture';
import { scriptedLogsApi } from '../../test/scriptedLogsApi';
import { LogsStreamCard } from './LogsStreamCard';

vi.mock('../../inspector/useChartInspect', () => ({ useChartInspect: () => ({}) }));

const input: LogPagerInput = {
  tenant: 'demo',
  query: '{app="checkout"}',
  fromMs: 1795089600000,
  toMs: 1795093200000,
  widthPx: 800,
  direction: 'backward',
};

let restore: () => void = () => undefined;
beforeEach(() => {
  restore = installLayout({ width: 800, height: 400 });
});
afterEach(() => {
  restore();
});

function Card(p: { pager: LogPager; mode: LogMode; api: Pick<Api, 'queryPatterns'> }) {
  const state = useLogPagerState(p.pager);
  return (
    <TimeZoneContext.Provider value="UTC">
      <LogsStreamCard
        q={input.query}
        pager={p.pager}
        state={state}
        wrap={false}
        onWrapChange={vi.fn()}
        minimap
        onMinimapChange={vi.fn()}
        prettify={false}
        onPrettifyChange={vi.fn()}
        dedupe="off"
        onDedupeChange={vi.fn()}
        mode={p.mode}
        onModeChange={vi.fn()}
        patternBaseline="7d"
        onPatternBaselineChange={vi.fn()}
        patternsApi={p.api}
        onDirectionChange={vi.fn()}
        onRerun={vi.fn()}
        onNarrow={vi.fn()}
      />
    </TimeZoneContext.Provider>
  );
}

/** A pager whose one page of 3 lines is complete. */
async function completePager(): Promise<LogPager> {
  const logs = scriptedLogsApi();
  const pager = new LogPager(logs, input);
  void pager.start();
  await act(() => logs.resolve(0, streamsResult(logFrame(pageRows(0, 3)), null)));
  return pager;
}

const notice = () => screen.queryByRole('status', { name: 'Query notices' });

describe('unit:log-patterns-view (LogsStreamCard)', () => {
  it('notice follows Patterns: its answer while shown, the pager in Lines', async () => {
    const api = scriptedPatternsApi();
    const p1 = await completePager();
    const r = render(<Card pager={p1} mode="lines" api={api} />);
    expect(notice()).toBeNull();

    r.rerender(<Card pager={p1} mode="patterns" api={api} />);
    await waitFor(() => {
      expect(api.calls).toHaveLength(1);
    });
    expect(notice()).toBeNull();
    await api.calls[0]?.resolve(
      patternsR({
        truncated: true,
        approximation: null,
        completeness: { ...EMPTY_COMPLETENESS, truncated: true },
      }),
    );
    await waitFor(() => {
      expect(within(notice() ?? document.body).getByText('Partial data')).toBeInTheDocument();
    });

    const p2 = await completePager();
    r.rerender(<Card pager={p2} mode="patterns" api={api} />);
    await waitFor(() => {
      expect(api.calls).toHaveLength(2);
    });
    await api.calls[1]?.resolve(
      patternsR({
        approximation: null,
        completeness: { ...EMPTY_COMPLETENESS, warnings: ['NEW not verified for 2 patterns'] },
      }),
    );
    await waitFor(() => {
      expect(within(notice() ?? document.body).getByText('Warnings')).toBeInTheDocument();
    });
    expect(
      within(notice() ?? document.body).getByText('NEW not verified for 2 patterns'),
    ).toBeInTheDocument();

    const p3 = await completePager();
    r.rerender(<Card pager={p3} mode="patterns" api={api} />);
    await waitFor(() => {
      expect(api.calls).toHaveLength(3);
    });
    const cov = patternsR().coverage;
    if (cov === null) throw new Error('R has coverage');
    await api.calls[2]?.resolve(patternsR({ coverage: { ...cov, unverified: 2 } }));
    await waitFor(() => {
      expect(
        within(notice() ?? document.body).getByText(
          'NEW compares templates with the baseline window; 2 not checked',
        ),
      ).toBeInTheDocument();
    });

    r.rerender(<Card pager={p3} mode="lines" api={api} />);
    await waitFor(() => {
      expect(notice()).toBeNull();
    });
  });
});
