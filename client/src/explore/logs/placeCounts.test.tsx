// unit:log-page places (SRF-081): one read for the lines and errors of the places, which follows the clock.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { ApiContext } from '../../app/providers';
import { ApiError } from '../../api/types';
import { flush, placesAnswer, scriptedLogsPageApi } from '../../test/logsPageKit';
import { usePlaceCounts } from './placeCounts';
import type { LogFieldsAsk } from './useLogFields';

const HOUR = 3_600_000;
const T0 = 1_700_000_000_000;

const ask = (o: Partial<LogFieldsAsk> = {}, laterMs = 0): LogFieldsAsk => ({
  tenant: 'demo',
  q: '',
  window: { fromMs: T0 + laterMs - HOUR, toMs: T0 + laterMs },
  range: 'now-1h|now|UTC',
  epoch: 0,
  filters: [],
  ...o,
});

function mount(first = ask()) {
  const s = scriptedLogsPageApi();
  const client = new QueryClient();
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <ApiContext.Provider value={s.api}>{children}</ApiContext.Provider>
    </QueryClientProvider>
  );
  const open = (a: LogFieldsAsk) =>
    renderHook((p: LogFieldsAsk) => usePlaceCounts(p, 'app', true), {
      wrapper: Wrapper,
      initialProps: a,
    });
  return { ...s, open, ...open(first) };
}

describe('unit:log-page places', () => {
  it('follow the auto-refresh, once a minute at most, and stay meanwhile', async () => {
    const s = mount();
    await flush();
    expect(s.places.map((p) => p.req)).toEqual([{ label: 'app', fromMs: T0 - HOUR, toMs: T0 }]);
    await s.places[0]?.resolve(placesAnswer({ a: [1, 0] }));
    for (const later of [15_000, 30_000, 59_000]) {
      s.rerender(ask({}, later));
      await flush();
    }
    expect(s.places).toHaveLength(1);
    s.rerender(ask({}, 60_000));
    await flush();
    expect(s.places).toHaveLength(2);
    expect(s.places[1]?.req.toMs).toBe(T0 + 60_000);
    expect(s.result.current.places?.get('a')?.lines).toBe(1);
    // A read that is slow, or fails, isn't followed by another any sooner.
    s.rerender(ask({}, 90_000));
    await s.places[1]?.reject(new ApiError('unavailable', 'x'));
    s.rerender(ask({}, 110_000));
    await flush();
    expect(s.places).toHaveLength(2);
    expect(s.result.current.places?.get('a')?.lines).toBe(1);
    s.rerender(ask({}, 125_000));
    await flush();
    expect(s.places).toHaveLength(3);
    await s.places[2]?.resolve(placesAnswer({ a: [2, 0] }));
    expect(s.result.current.places?.get('a')?.lines).toBe(2);
  });

  it('say as of when they are once later counts have failed for some minutes', async () => {
    const s = mount();
    await flush();
    await s.places[0]?.resolve({ ...placesAnswer({ a: [1, 0] }), asOf: T0 + 7 });
    for (let minute = 1; minute < 5; minute++) {
      s.rerender(ask({}, minute * 60_000));
      await flush();
      await s.places.at(-1)?.reject(new ApiError('unavailable', 'x'));
      expect(s.result.current.oldAsOf).toBeNull();
    }
    s.rerender(ask({}, 5 * 60_000));
    expect(s.result.current.oldAsOf).toBe(T0 + 7);
    await flush();
    await s.places.at(-1)?.resolve({ ...placesAnswer({ a: [2, 0] }), asOf: T0 + 300_000 });
    expect(s.result.current.oldAsOf).toBeNull();
  });

  it('are kept for a minute, but an unfinished count goes on with the next visit', async () => {
    const s = mount();
    await flush();
    await s.places[0]?.resolve(placesAnswer({ a: [1, 0] }));
    s.unmount();
    const again = s.open(ask({}, 5000));
    await flush();
    expect(s.places).toHaveLength(1);
    // It follows the clock from the time that was counted.
    again.rerender(ask({}, 61_000));
    await flush();
    expect(s.places).toHaveLength(2);
    await s.places[1]?.resolve(placesAnswer({ a: 'not_counted' }, false));
    again.unmount();
    s.open(ask({}, 62_000));
    await flush();
    expect(s.places).toHaveLength(3);
  });

  it('of another tenant, or with other filters, are never shown', async () => {
    const s = mount();
    await flush();
    await s.places[0]?.resolve(placesAnswer({ a: [1, 0] }));
    // Refresh now asks the same again: the numbers stay until the new ones are there.
    s.rerender(ask({ epoch: 1 }));
    await flush();
    expect(s.places).toHaveLength(2);
    expect(s.result.current.places?.get('a')?.lines).toBe(1);
    s.rerender(ask({ epoch: 1, filters: [{ key: 'env', value: 'p' }] }));
    expect(s.result.current.places).toBeNull();
    s.rerender(ask({ epoch: 1, tenant: 'other' }));
    expect(s.result.current.places).toBeNull();
  });
});
