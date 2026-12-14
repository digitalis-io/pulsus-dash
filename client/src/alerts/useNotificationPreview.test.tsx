import { cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import type { AlertNotificationPreview, AlertNotificationPreviewRequest } from '../api/types';
import { ApiContext } from '../app/providers';
import { useNotificationPreview } from './notificationPreview';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function answer(source: 'job' | 'backtest'): AlertNotificationPreview {
  return {
    renderedAt: source === 'job' ? 1 : 2,
    identity: 'saved',
    notify: true,
    source,
    status: 'firing',
    alerts: 1,
    policyVersion: null,
    groupIdPlaceholder: false,
    truncated: false,
    targets: [],
  };
}

/** A promise and its resolve. */
function deferred(): {
  p: Promise<AlertNotificationPreview>;
  resolve: (v: AlertNotificationPreview) => void;
} {
  let resolve: (v: AlertNotificationPreview) => void = () => undefined;
  const p = new Promise<AlertNotificationPreview>((r) => {
    resolve = r;
  });
  return { p, resolve };
}

const reqA: AlertNotificationPreviewRequest = {
  rule: { uid: 'a' },
  firing: { job: '00000000-0000-0000-0000-00000000000a' },
};
const reqB: AlertNotificationPreviewRequest = {
  rule: { uid: 'b' },
  firing: { job: '00000000-0000-0000-0000-00000000000b' },
};

function hook(api: StubApi, initial: AlertNotificationPreviewRequest | null) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <ApiContext.Provider value={api}>{children}</ApiContext.Provider>
  );
  return renderHook(
    (p: { req: AlertNotificationPreviewRequest | null }) => useNotificationPreview(p.req),
    {
      wrapper,
      initialProps: { req: initial },
    },
  );
}

describe('useNotificationPreview (#709 review r2)', () => {
  it('a request answering after the selection became null leaves nothing shown', async () => {
    const api = new StubApi();
    const a = deferred();
    const spy = vi.spyOn(api, 'previewNotification').mockReturnValueOnce(a.p);
    const h = hook(api, reqA);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    h.rerender({ req: null });
    a.resolve(answer('job'));
    await new Promise((r) => setTimeout(r, 50));
    expect(h.result.current).toEqual({ data: null, loading: false, error: null });
  });

  it("an older request answering late never overwrites the newer one's result", async () => {
    const api = new StubApi();
    const a = deferred();
    const b = deferred();
    const spy = vi
      .spyOn(api, 'previewNotification')
      .mockReturnValueOnce(a.p)
      .mockReturnValueOnce(b.p);
    const h = hook(api, reqA);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    h.rerender({ req: reqB });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(2);
    });
    // A answers while B is in flight: B is still loading, nothing of A is shown.
    a.resolve(answer('job'));
    await new Promise((r) => setTimeout(r, 50));
    expect(h.result.current.data).toBeNull();
    expect(h.result.current.loading).toBe(true);
    b.resolve(answer('backtest'));
    await waitFor(() => {
      expect(h.result.current.data?.source).toBe('backtest');
    });
    expect(h.result.current.loading).toBe(false);
  });

  it('an older request answering after the newer one answered changes nothing', async () => {
    const api = new StubApi();
    const a = deferred();
    const b = deferred();
    const spy = vi
      .spyOn(api, 'previewNotification')
      .mockReturnValueOnce(a.p)
      .mockReturnValueOnce(b.p);
    const h = hook(api, reqA);
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
    h.rerender({ req: reqB });
    await waitFor(() => {
      expect(spy).toHaveBeenCalledTimes(2);
    });
    b.resolve(answer('backtest'));
    await waitFor(() => {
      expect(h.result.current.data?.source).toBe('backtest');
    });
    a.resolve(answer('job'));
    await new Promise((r) => setTimeout(r, 50));
    expect(h.result.current.data?.source).toBe('backtest');
    expect(h.result.current.loading).toBe(false);
  });
});
